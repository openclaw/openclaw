import path from "node:path";
import { expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { QuotaSuspension } from "../../../config/sessions/types.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import { agentSessionQueuePromptContext } from "../../sessions/agent-session-prompting.js";
import { convertToLlm } from "../../sessions/messages.js";
import { sessionManagerCaptureCustomMessageWrite } from "../../sessions/session-manager-entries.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../stream-message-shared.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptHistory } from "./attempt-history-prepare.js";
import { projectSystemUpdateMessage } from "./runtime-context-prompt.js";

// mock-isolation: Inject a single session-state activation failure while keeping SQLite persistence real.
vi.mock("../../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    patchSessionEntryCore: vi.fn(actual.patchSessionEntryCore),
  };
});

type Target = { agentId: string; sessionId: string; sessionKey: string; storePath: string };

const assistantReply = (text: string, timestamp: number) => ({
  ...buildAssistantMessage({
    model: { api: "openai-completions", provider: "first", id: "old-model" },
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: buildUsageWithNoCost({}),
  }),
  timestamp,
});

async function seedChat(
  dir: string,
  quotaSuspension?: QuotaSuspension,
  currentUserIdempotencyKey?: string,
) {
  setRuntimeConfigSnapshot({});
  const target: Target = {
    agentId: "main",
    sessionId: "quota-handoff-session",
    sessionKey: "agent:main:quota-handoff",
    storePath: path.join(dir, "agents", "main", "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, {
    sessionId: target.sessionId,
    updatedAt: 1,
    ...(quotaSuspension ? { quotaSuspension } : {}),
  });
  const baseTime = Date.now() - 10_000;
  const manager = await SessionManager.openAsync(target, dir);
  await manager.appendMessageAsync(makeUserMessage("Start the migration", baseTime));
  await manager.appendMessageAsync(assistantReply("Checked schema.", baseTime + 1));
  await manager.appendMessageAsync({
    ...makeUserMessage("Continue", baseTime + 2),
    ...(currentUserIdempotencyKey ? { idempotencyKey: currentUserIdempotencyKey } : {}),
  });
  return { dir, target };
}

async function prepareHistory(
  target: Target,
  dir: string,
  configureManager?: (manager: SessionManager) => void,
  savedUserIdempotencyKey?: string,
) {
  const manager = await SessionManager.openAsync(target, dir);
  configureManager?.(manager);
  const queuedPromptContext: unknown[] = [];
  const initialMessages = manager.buildSessionContext().messages;
  const savedUser = savedUserIdempotencyKey
    ? initialMessages.find(
        (message) =>
          message.role === "user" &&
          "idempotencyKey" in message &&
          message.idempotencyKey === savedUserIdempotencyKey,
      )
    : undefined;
  const agent = {
    state: {
      messages: savedUser
        ? initialMessages.filter((message) => message !== savedUser)
        : initialMessages,
    },
  };
  await prepareEmbeddedAttemptHistory(
    {
      attempt: {
        model: {
          api: "openai-completions",
          provider: "fallback",
          id: "fallback-model",
          contextWindow: 32_000,
        },
        modelId: "fallback-model",
        provider: "fallback",
        sessionId: target.sessionId,
        sessionKey: target.sessionKey,
        contextTokenBudget: 32_000,
        config: { session: { store: target.storePath } },
      },
      prepared: {
        systemPrompt: { systemPromptText: "System" },
        sessionRuntime: {
          agentSession: {
            compactionEnabled: false,
            activeSession: {
              agent,
              get messages() {
                return agent.state.messages;
              },
              [agentSessionQueuePromptContext]: (message: unknown) => {
                queuedPromptContext.push(message);
                return () => undefined;
              },
            },
            settingsManager: SettingsManager.inMemory(),
          },
          ...(savedUser ? { preparedUserTurnMessage: savedUser } : {}),
          boundary: {},
          sessionManager: manager,
          toolResultPromptProjectionState: createToolResultPromptProjectionState(),
          transcriptPolicy: {},
          transport: { effectiveExtraParams: {} },
          state: { systemPromptText: "System" },
        },
        toolCatalog: {
          toolSearchRunPlan: {
            capabilityToolNames: new Set(),
            replayAllowedToolNames: new Set(),
          },
        },
      },
      setup: {
        sessionAgentId: "main",
        effectiveWorkspace: dir,
        prepStages: createStageTimingTracker(() => 0),
      },
    } as unknown as Parameters<typeof prepareEmbeddedAttemptHistory>[0],
    () => undefined,
  );
  return {
    messages: structuredClone(agent.state.messages),
    llmMessages: structuredClone(convertToLlm(agent.state.messages)),
    queuedPromptContext: structuredClone(queuedPromptContext),
    savedUser: savedUser ? structuredClone(savedUser) : undefined,
  };
}

function handoffEntries(manager: SessionManager) {
  return manager
    .getBranch()
    .filter(
      (entry) => entry.type === "custom_message" && entry.customType === "openclaw.system-update",
    );
}

it("persists the quota-resume handoff identically across transcript reload", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const suspendedAt = Date.now();
    const { dir, target } = await seedChat(stateDir, {
      schemaVersion: 1,
      suspendedAt,
      state: "resuming",
      reason: "quota_exhausted",
      failedProvider: "first",
      failedModel: "old-model",
      summary: "Finish migrating the index",
    });

    const firstRun = await prepareHistory(target, dir);
    await cleanupSessionStateForTest({ stateDir: dir });
    const reloaded = await prepareHistory(target, dir);
    const entry = await readSessionEntryInWorker(target);
    const manager = await SessionManager.openAsync(target, dir);
    const branch = manager.getBranch();

    expect(reloaded.messages).toEqual(firstRun.messages);
    expect(reloaded.llmMessages).toEqual(firstRun.llmMessages);
    expect(firstRun.messages).toHaveLength(4);
    expect(firstRun.messages.at(-1)).toMatchObject({
      role: "custom",
      customType: "openclaw.system-update",
      display: false,
      details: { kind: "runtime-context", turnScoped: false, quotaHandoffSuspendedAt: suspendedAt },
      content: expect.stringContaining("Finish migrating the index"),
    });
    const briefing = firstRun.messages.at(-1)!;
    expect(projectSystemUpdateMessage(briefing)).toMatchObject({
      role: "user",
      content: expect.stringContaining("[SYSTEM HANDOFF]"),
    });
    expect(branch.at(-1)).toMatchObject({ type: "custom_message" });
    const savedUser = branch.find(
      (branchEntry) =>
        branchEntry.type === "message" &&
        branchEntry.message.role === "user" &&
        branchEntry.message.content === "Continue",
    );
    expect(savedUser).toBeDefined();
    expect(branch.indexOf(savedUser!)).toBeLessThan(branch.length - 1);
    expect(entry?.quotaSuspension?.state).toBe("active");
  });
});

it("does not duplicate the handoff when retrying after session-state activation fails", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const suspendedAt = Date.now();
    const { dir, target } = await seedChat(stateDir, {
      schemaVersion: 1,
      suspendedAt,
      state: "resuming",
      reason: "quota_exhausted",
      failedProvider: "first",
      failedModel: "old-model",
      summary: "Resume after patch failure",
    });

    vi.mocked(patchSessionEntryCore).mockRejectedValueOnce(new Error("activation write failed"));
    await expect(prepareHistory(target, dir)).rejects.toThrow("activation write failed");
    expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("resuming");

    await cleanupSessionStateForTest({ stateDir: dir });
    const retried = await prepareHistory(target, dir);
    await cleanupSessionStateForTest({ stateDir: dir });
    const reloaded = await prepareHistory(target, dir);
    const manager = await SessionManager.openAsync(target, dir);

    expect(handoffEntries(manager)).toHaveLength(1);
    expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("active");
    expect(reloaded.messages).toEqual(retried.messages);
    expect(reloaded.llmMessages).toEqual(retried.llmMessages);
  });
});

it("keeps the retry identity when a write hook edits the briefing details", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const suspendedAt = Date.now();
    const { dir, target } = await seedChat(stateDir, {
      schemaVersion: 1,
      suspendedAt,
      state: "resuming",
      reason: "quota_exhausted",
      failedProvider: "first",
      failedModel: "old-model",
      summary: "Hook edits details",
    });

    vi.mocked(patchSessionEntryCore).mockRejectedValueOnce(new Error("activation write failed"));
    await expect(
      prepareHistory(target, dir, (manager) => {
        manager[sessionManagerCaptureCustomMessageWrite] = () => (message) => ({
          ...message,
          details: {},
          content: `${message.content}\n[redacted]`,
        });
      }),
    ).rejects.toThrow("activation write failed");

    await cleanupSessionStateForTest({ stateDir: dir });
    const retried = await prepareHistory(target, dir);
    const manager = await SessionManager.openAsync(target, dir);
    const handoffs = handoffEntries(manager);

    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({
      details: { quotaHandoffSuspendedAt: suspendedAt },
      content: expect.stringContaining("[redacted]"),
    });
    expect(retried.messages.at(-1)).toMatchObject({
      content: expect.stringContaining("[redacted]"),
    });
    expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("active");
  });
});

it("treats a hook-blocked handoff as omitted and still marks the session active", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const { dir, target } = await seedChat(stateDir, {
      schemaVersion: 1,
      suspendedAt: Date.now(),
      state: "resuming",
      reason: "quota_exhausted",
      failedProvider: "first",
      failedModel: "old-model",
      summary: "Blocked by write hook",
    });

    const firstRun = await prepareHistory(target, dir, (manager) => {
      manager[sessionManagerCaptureCustomMessageWrite] = () => () => undefined;
    });
    await cleanupSessionStateForTest({ stateDir: dir });
    const reloaded = await prepareHistory(target, dir);
    const manager = await SessionManager.openAsync(target, dir);

    expect(firstRun.messages).toHaveLength(3);
    expect(firstRun.messages.some((message) => message.role === "custom")).toBe(false);
    expect(reloaded.messages).toEqual(firstRun.messages);
    expect(reloaded.llmMessages).toEqual(firstRun.llmMessages);
    expect(handoffEntries(manager)).toHaveLength(0);
    expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("active");
  });
});

it("keeps quota suspension resuming when persisting the handoff fails", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const { dir, target } = await seedChat(stateDir, {
      schemaVersion: 1,
      suspendedAt: Date.now(),
      state: "resuming",
      reason: "quota_exhausted",
      failedProvider: "first",
      failedModel: "old-model",
      summary: "Persistence fails",
    });

    await expect(
      prepareHistory(target, dir, (manager) => {
        vi.spyOn(manager, "appendCustomMessageEntryAsync").mockRejectedValueOnce(
          new Error("transcript write failed"),
        );
      }),
    ).rejects.toThrow("transcript write failed");

    expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("resuming");
    const manager = await SessionManager.openAsync(target, dir);
    expect(manager.buildSessionContext().messages).toHaveLength(3);
  });
});

it("leaves a session without a quota suspension unchanged across reload", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const { dir, target } = await seedChat(stateDir);

    const firstRun = await prepareHistory(target, dir);
    await cleanupSessionStateForTest({ stateDir: dir });
    const reloaded = await prepareHistory(target, dir);

    expect(firstRun.messages).toHaveLength(3);
    expect(firstRun.messages.some((message) => message.role === "custom")).toBe(false);
    expect(JSON.stringify(firstRun.messages)).not.toContain("[SYSTEM HANDOFF]");
    expect(reloaded.messages).toEqual(firstRun.messages);
    expect(reloaded.llmMessages).toEqual(firstRun.llmMessages);
  });
});

it("queues the briefing after a saved keyed user turn restored by prompt submission", async () => {
  await withOpenClawTestState({ label: "quota-handoff" }, async ({ stateDir }) => {
    const key = "quota:saved-user";
    const { dir, target } = await seedChat(
      stateDir,
      {
        schemaVersion: 1,
        suspendedAt: Date.now(),
        state: "resuming",
        reason: "quota_exhausted",
        failedProvider: "first",
        failedModel: "old-model",
        summary: "Saved keyed user",
      },
      key,
    );

    const firstRun = await prepareHistory(target, dir, undefined, key);
    await cleanupSessionStateForTest({ stateDir: dir });
    const reloaded = await prepareHistory(target, dir);

    expect(firstRun.messages).toHaveLength(2);
    expect(firstRun.messages.some((message) => message.role === "custom")).toBe(false);
    expect(firstRun.queuedPromptContext).toHaveLength(1);
    expect(firstRun.queuedPromptContext[0]).toMatchObject({
      role: "custom",
      content: expect.stringContaining("Saved keyed user"),
    });
    expect([...firstRun.messages, firstRun.savedUser, ...firstRun.queuedPromptContext]).toEqual(
      reloaded.messages,
    );

    const manager = await SessionManager.openAsync(target, dir);
    const queued = firstRun.queuedPromptContext[0] as {
      customType: string;
      content: string;
      display: boolean;
      details: unknown;
      timestamp: number;
    };
    await manager.appendCustomMessageEntryAsync(
      queued.customType,
      queued.content,
      queued.display,
      queued.details,
      queued.timestamp,
    );
    expect(handoffEntries(manager)).toHaveLength(1);
  });
});
