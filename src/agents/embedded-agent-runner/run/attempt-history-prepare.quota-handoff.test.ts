import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import {
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { QuotaSuspension } from "../../../config/sessions/types.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import { convertToLlm } from "../../sessions/messages.js";
import { sessionManagerCaptureCustomMessageWrite } from "../../sessions/session-manager-entries.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../stream-message-shared.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptHistory } from "./attempt-history-prepare.js";

// mock-isolation: Inject a single session-state activation failure while keeping SQLite persistence real.
vi.mock("../../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    patchSessionEntryCore: vi.fn(actual.patchSessionEntryCore),
  };
});

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    for (const stateDir of tempDirs.dirs) {
      await cleanupSessionStateForTest({ stateDir });
    }
    cleanup();
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  });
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

async function seedChat(quotaSuspension?: QuotaSuspension) {
  const dir = tempDirs.make("openclaw-quota-handoff-");
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  setRuntimeConfigSnapshot({});
  const target: Target = {
    agentId: "main",
    sessionId: "quota-handoff-session",
    sessionKey: "agent:main:quota-handoff",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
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
  await manager.appendMessageAsync(makeUserMessage("Continue", baseTime + 2));
  return { dir, target };
}

async function prepareHistory(
  target: Target,
  dir: string,
  configureManager?: (manager: SessionManager) => void,
) {
  const manager = await SessionManager.openAsync(target, dir);
  configureManager?.(manager);
  const agent = { state: { messages: manager.buildSessionContext().messages } };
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
            },
            settingsManager: SettingsManager.inMemory(),
          },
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
  };
}

it("persists the quota-resume handoff identically across transcript reload", async () => {
  const suspendedAt = Date.now();
  const { dir, target } = await seedChat({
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

  expect(reloaded.messages).toEqual(firstRun.messages);
  expect(reloaded.llmMessages).toEqual(firstRun.llmMessages);
  expect(firstRun.messages).toHaveLength(4);
  expect(firstRun.messages.at(-1)).toMatchObject({
    role: "custom",
    customType: "openclaw.quota-handoff",
    display: false,
    content: expect.stringContaining("Finish migrating the index"),
  });
  expect(firstRun.messages.at(-1)).toMatchObject({
    role: "custom",
    customType: "openclaw.quota-handoff",
    display: false,
    details: { suspendedAt },
    content: expect.stringContaining("[SYSTEM HANDOFF]"),
  });
  expect(firstRun.llmMessages.at(-1)).toMatchObject({
    role: "user",
    synthetic: true,
  });
  expect(entry?.quotaSuspension?.state).toBe("active");
});

it("does not duplicate the handoff when retrying after session-state activation fails", async () => {
  const suspendedAt = Date.now();
  const { dir, target } = await seedChat({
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
  const handoffs = manager
    .getBranch()
    .filter(
      (entry) => entry.type === "custom_message" && entry.customType === "openclaw.quota-handoff",
    );

  expect(handoffs).toHaveLength(1);
  expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("active");
  expect(reloaded.messages).toEqual(retried.messages);
  expect(reloaded.llmMessages).toEqual(retried.llmMessages);
});

it("treats a hook-blocked handoff as omitted and still marks the session active", async () => {
  const { dir, target } = await seedChat({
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
  expect(
    manager
      .getBranch()
      .some(
        (entry) => entry.type === "custom_message" && entry.customType === "openclaw.quota-handoff",
      ),
  ).toBe(false);
  expect((await readSessionEntryInWorker(target))?.quotaSuspension?.state).toBe("active");
});

it("keeps quota suspension resuming when persisting the handoff fails", async () => {
  const { dir, target } = await seedChat({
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

it("leaves a session without a quota suspension unchanged across reload", async () => {
  const { dir, target } = await seedChat();

  const firstRun = await prepareHistory(target, dir);
  await cleanupSessionStateForTest({ stateDir: dir });
  const reloaded = await prepareHistory(target, dir);

  expect(firstRun.messages).toHaveLength(3);
  expect(firstRun.messages.some((message) => message.role === "custom")).toBe(false);
  expect(JSON.stringify(firstRun.messages)).not.toContain("[SYSTEM HANDOFF]");
  expect(reloaded.messages).toEqual(firstRun.messages);
  expect(reloaded.llmMessages).toEqual(firstRun.llmMessages);
});
