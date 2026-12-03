import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";

const flushPlanMocks = vi.hoisted(() => ({
  resolveMemoryFlushPlanForRun: vi.fn(),
}));

vi.mock("./memory-flush-plan.js", () => ({
  resolveMemoryFlushPlanForRun: flushPlanMocks.resolveMemoryFlushPlanForRun,
  isToolsMemoryFlushPlan: (plan: { persistenceToolNames?: unknown }) =>
    plan.persistenceToolNames !== undefined,
}));

import { maybeRunAcpMemoryFlush } from "./acp-memory-flush.js";

function createMeta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "antigravity",
    runtimeSessionName: "acp-session-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: 1_000,
    ...overrides,
  };
}

describe("maybeRunAcpMemoryFlush", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeWorkspace(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acp-flush-"));
    tempDirs.push(dir);
    return dir;
  }

  it("skips when no memory flush plan is active", async () => {
    flushPlanMocks.resolveMemoryFlushPlanForRun.mockReturnValue(null);
    const workspaceDir = await makeWorkspace();
    const result = await maybeRunAcpMemoryFlush({
      cfg: {} as OpenClawConfig,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      workspaceDir,
      meta: createMeta({ memoryFlushTurnCount: 25 }),
      nowMs: Date.UTC(2026, 11, 3, 12, 0, 0),
    });

    expect(result).toEqual({
      flushed: false,
      reason: "no-plan",
      nextTurnCount: 26,
    });
  });

  it("skips when neither turn count nor token usage crosses threshold", async () => {
    flushPlanMocks.resolveMemoryFlushPlanForRun.mockReturnValue({
      pluginId: "memory-core",
      selectedSlotOwner: true,
      plan: {
        relativePath: "memory/2026-12-03.md",
        prompt: "Flush",
        systemPrompt: "Sys",
        softThresholdTokens: 4_000,
        forceFlushTranscriptBytes: 2_000_000,
        reserveTokensFloor: 20_000,
      },
    });
    const workspaceDir = await makeWorkspace();
    const result = await maybeRunAcpMemoryFlush({
      cfg: {} as OpenClawConfig,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      workspaceDir,
      meta: createMeta({ memoryFlushTurnCount: 1 }),
      usageTokens: 500,
      nowMs: Date.UTC(2026, 11, 3, 12, 0, 0),
    });

    expect(result).toEqual({
      flushed: false,
      reason: "below-threshold",
      nextTurnCount: 2,
    });
  });

  it("skips non-persistent or non-agy ACP runtimes", async () => {
    flushPlanMocks.resolveMemoryFlushPlanForRun.mockReturnValue({
      pluginId: "memory-core",
      selectedSlotOwner: true,
      plan: {
        relativePath: "memory/2026-12-03.md",
        prompt: "Flush",
        systemPrompt: "Sys",
        softThresholdTokens: 4_000,
        forceFlushTranscriptBytes: 2_000_000,
        reserveTokensFloor: 20_000,
      },
    });
    const workspaceDir = await makeWorkspace();
    const result = await maybeRunAcpMemoryFlush({
      cfg: {} as OpenClawConfig,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      workspaceDir,
      meta: createMeta({ agent: "codex", mode: "oneshot", memoryFlushTurnCount: 30 }),
      usageTokens: 50_000,
      nowMs: Date.UTC(2026, 11, 3, 12, 0, 0),
    });

    expect(result).toEqual({
      flushed: false,
      reason: "ineligible-runtime",
      nextTurnCount: 31,
    });
  });

  it("writes a bounded daily memory flush entry and resets turn counter when threshold is crossed", async () => {
    flushPlanMocks.resolveMemoryFlushPlanForRun.mockReturnValue({
      pluginId: "memory-core",
      selectedSlotOwner: true,
      plan: {
        relativePath: "memory/2026-12-03.md",
        prompt: "Flush",
        systemPrompt: "Sys",
        softThresholdTokens: 4_000,
        forceFlushTranscriptBytes: 2_000_000,
        reserveTokensFloor: 20_000,
      },
    });
    const workspaceDir = await makeWorkspace();
    const onFlushed = vi.fn(async () => {});
    const result = await maybeRunAcpMemoryFlush({
      cfg: {} as OpenClawConfig,
      agentId: "finance",
      sessionKey: "agent:finance:acp:1",
      workspaceDir,
      meta: createMeta({ memoryFlushTurnCount: 19 }),
      summaryText: "Decided Q4 cap is $1M.",
      onFlushed,
      nowMs: Date.UTC(2026, 11, 3, 12, 0, 0),
    });

    expect(result).toEqual({
      flushed: true,
      reason: "turn-threshold",
      nextTurnCount: 0,
      relativePath: "memory/2026-12-03.md",
    });
    const written = await fs.readFile(path.join(workspaceDir, "memory/2026-12-03.md"), "utf8");
    expect(written).toContain("Decided Q4 cap is $1M.");
    expect(written).toContain("acp-memory-flush");
    expect(onFlushed).toHaveBeenCalledTimes(1);
  });
});
