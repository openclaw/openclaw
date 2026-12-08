import fs from "node:fs/promises";
import path from "node:path";
// Tests continuation-owned run-reply-agent behaviors (silent continuation replies, post-compaction notices).
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import type { AgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { peekSystemEvents } from "../../infra/system-events.js";
import {
  rootDir,
  runEmbeddedAgentMock,
  setupAgentRunnerTestHooks,
  tempDirs,
} from "./agent-runner.misc.runreplyagent.test-support.js";
import { createBaseRun } from "./agent-runner.runreplyagent.test-support.js";
import { scheduleFollowupDrain } from "./queue.js";
import type { SessionEventExecution } from "./session-event-contract.js";

const requireRecord = createRequireRecord("record", "expected-label-object");

// Hoist mocks before static dependencies, mirroring agent-runner.misc.runreplyagent.test.ts.
await vi.hoisted(async () => {
  await import("./agent-runner.misc.runreplyagent.test-support.js");
});

setupAgentRunnerTestHooks();

describe("runReplyAgent auto-compaction token update", () => {
  async function runEmptyDirectReply(
    agentResult: Record<string, unknown>,
    options?: {
      agentEvents?: Array<{ stream: string; data: Record<string, unknown> }>;
      config?: OpenClawConfig;
      internalEventExecution?: SessionEventExecution;
      onBlockReply?: (payload: unknown) => Promise<void> | void;
      reasoningPayloadsEnabled?: boolean;
      onAgentRunTerminalOutcome?: (outcome: AgentRunTerminalOutcome) => void;
    },
  ) {
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 50_000,
    };
    const resultMeta = requireRecord(agentResult.meta, "agent result meta");
    const agentMeta = requireRecord(resultMeta.agentMeta, "agent result agent meta");
    runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      const onAgentEvent = requireRecord(params, "embedded agent params").onAgentEvent;
      if (typeof onAgentEvent === "function") {
        for (const event of options?.agentEvents ?? []) {
          await onAgentEvent(event);
        }
      }
      return {
        payloads: [],
        ...agentResult,
        meta: {
          ...resultMeta,
          agentMeta: {
            provider: "anthropic",
            model: "claude",
            ...agentMeta,
          },
          finalAssistantVisibleText: "",
        },
      };
    });

    if (options?.config) {
      setRuntimeConfigSnapshot(options.config);
    }
    return createBaseRun({
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        config: options?.config ?? {},
        reasoningLevel: "on",
        ...(options?.internalEventExecution
          ? { internalEventExecution: options.internalEventExecution }
          : {}),
      },
      reply: {
        opts:
          options?.onBlockReply ||
          options?.reasoningPayloadsEnabled ||
          options?.onAgentRunTerminalOutcome
            ? {
                ...(options.onBlockReply ? { onBlockReply: options.onBlockReply } : {}),
                ...(options.reasoningPayloadsEnabled ? { reasoningPayloadsEnabled: true } : {}),
                ...(options.onAgentRunTerminalOutcome
                  ? { onAgentRunTerminalOutcome: options.onAgentRunTerminalOutcome }
                  : {}),
              }
            : undefined,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      },
    }).run();
  }

  it("keeps continuation-only direct replies silent", async () => {
    const result = await runEmptyDirectReply(
      {
        payloads: [],
        meta: { agentMeta: {}, finalAssistantRawText: "CONTINUE_WORK:5" },
      },
      {
        config: {
          agents: {
            defaults: {
              continuation: { enabled: true },
            },
          },
        },
      },
    );

    expect(result).toBeUndefined();
  });

  // Upstream retired heartbeat turns (#180192, #180563). A continuation wake is a session-event
  // turn, so the empty-reply silence it relies on belongs to event turns.
  const eventExecution = (): SessionEventExecution => ({
    onStarted: () => {},
    onTerminal: () => {},
  });

  it("keeps an empty event-turn reply silent", async () => {
    const result = await runEmptyDirectReply(
      { meta: { agentMeta: {} } },
      { internalEventExecution: eventExecution(), reasoningPayloadsEnabled: true },
    );

    expect(result).toBeUndefined();
  });

  it("keeps an empty transport-silent (deliver: false) event-turn reply silent", async () => {
    const result = await runEmptyDirectReply(
      { meta: { agentMeta: {} } },
      {
        internalEventExecution: { ...eventExecution(), deliver: false },
        reasoningPayloadsEnabled: true,
      },
    );

    expect(result).toBeUndefined();
  });

  it("still tells an ordinary user turn with an empty reply that no answer was returned", async () => {
    const result = await runEmptyDirectReply(
      { meta: { agentMeta: {} } },
      { reasoningPayloadsEnabled: true },
    );

    expect(result).toMatchObject({
      isStatusNotice: true,
      text: "No answer was returned. Ask again if you still need one.",
    });
  });

  it("queues the continuation event before starting a queued followup drain", async () => {
    const workspaceDir = tempDirs.make("openclaw-post-compaction-queued-followup-");
    await fs.writeFile(
      path.join(workspaceDir, "AGENTS.md"),
      "## Session Startup\nRead the queued workspace startup file.\n\n## Red Lines\nNever skip startup context after compaction.\n",
      "utf-8",
    );
    const sessionKey = "main";
    const sessionEntry = { sessionId: "session", updatedAt: Date.now(), totalTokens: 50_000 };
    runEmbeddedAgentMock.mockImplementationOnce(async (params) => {
      const onAgentEvent = requireRecord(params, "embedded agent params").onAgentEvent;
      if (typeof onAgentEvent === "function") {
        await onAgentEvent({ stream: "compaction", data: { phase: "start" } });
        await onAgentEvent({ stream: "compaction", data: { phase: "end", completed: true } });
      }
      return { payloads: [{ text: "ok" }], meta: { agentMeta: {} } };
    });

    vi.mocked(scheduleFollowupDrain).mockImplementation((key) => {
      const events = peekSystemEvents(resolveSystemEventQueueKey(key, "main"));
      expect(events).toHaveLength(1);
      expect(events[0]).toContain("[system:post-compaction] Session compacted");
      expect(events[0]).toContain("Queued 0 post-compaction delegate(s)");
      expect(events[0]).not.toContain("Read the queued workspace startup file.");
    });

    await createBaseRun({
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        workspaceDir,
        reasoningLevel: "on",
        // A persisted legacy config can reach this boundary before Doctor removes the retired key.
        config: {
          agents: {
            defaults: {
              compaction: { postCompactionSections: ["Session Startup", "Red Lines"] },
            },
          },
        } as OpenClawConfig,
      },
      reply: {
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      },
    }).run();

    expect(scheduleFollowupDrain).toHaveBeenCalledTimes(1);
  });
});

// PR-NOTES F3: the post-compaction continuation is driven by the current turn's
// contextManagement.lastTurnCompactions. The aggregate agentMeta.compactionCount is a
// diagnostic fallback only when the turn did not finish (incomplete or timed out).
describe("runReplyAgent operational compaction count", () => {
  it.each([
    {
      name: "a completed turn reporting only the aggregate agentMeta.compactionCount",
      meta: { agentMeta: { compactionCount: 1 } },
      continued: false,
    },
    {
      name: "a completed turn reporting current-turn lastTurnCompactions",
      meta: { agentMeta: { compactionCount: 0 }, contextManagement: { lastTurnCompactions: 1 } },
      continued: true,
    },
    {
      name: "a timed-out turn falling back to the aggregate count",
      meta: { agentMeta: { compactionCount: 1 }, timeoutPhase: "provider" },
      continued: true,
    },
    {
      name: "an incomplete turn falling back to the aggregate count",
      meta: {
        agentMeta: { compactionCount: 1 },
        error: { kind: "incomplete_turn", message: "incomplete" },
      },
      continued: true,
    },
  ])("queues the post-compaction continuation for $name: $continued", async (scenario) => {
    const workspaceDir = tempDirs.make("openclaw-operational-compaction-workspace-");
    await fs.writeFile(
      path.join(workspaceDir, "AGENTS.md"),
      "## Session Startup\nRead the operational startup file.\n",
      "utf-8",
    );
    const sessionKey = "main";
    const sessionEntry = { sessionId: "session", updatedAt: Date.now(), totalTokens: 50_000 };
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {
        ...scenario.meta,
        agentMeta: {
          ...scenario.meta.agentMeta,
          lastCallUsage: { input: 10_000, output: 500, total: 10_500 },
        },
      },
    });

    await createBaseRun({
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        workspaceDir,
        reasoningLevel: "on",
      },
      reply: {
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
      },
    }).run();

    const events = peekSystemEvents(resolveSystemEventQueueKey(sessionKey, "main"));
    if (scenario.continued) {
      expect(events).toHaveLength(1);
      expect(events[0]).toContain("[system:post-compaction] Session compacted");
      expect(events[0]).not.toContain("Read the operational startup file.");
    } else {
      expect(events).toHaveLength(0);
    }
  });
});
