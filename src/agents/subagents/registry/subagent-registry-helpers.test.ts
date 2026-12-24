import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { defaultRuntime } from "../../../runtime.js";
import {
  createSubagentRunRecord,
  type SubagentRunRecordOverrides,
} from "../../subagent-test-fixtures.test-helpers.js";
import { resolveSubagentSessionAttachmentRootDir } from "../subagent-attachment-paths.js";
import { updateSwarmCollectorCompletion } from "../swarm/swarm-collector.js";
import {
  capFrozenResultText,
  resolveAnnounceRetryDelayMs,
  safeRemoveAttachmentsDir,
  updateSubagentArchiveAtMs,
} from "./subagent-registry-helpers.js";
import { joinHeldSubagentReply } from "./subagent-registry-run-pause.js";
function createRunEntry(overrides: Omit<SubagentRunRecordOverrides, "runId">) {
  return createSubagentRunRecord({
    runId: "run-1",
    task: "finish the task",
    retainAttachmentsOnKeep: true,
    createdAt: 500,
    startedAt: 1_000,
    ...overrides,
  });
}

it.each([
  [0, [15_000, 30_000, 60_000, 120_000, 240_000, 250_000, 250_000, 250_000, 250_000, 250_000]],
  [1, [18_000, 36_000, 72_000, 144_000, 288_000, 300_000, 300_000, 300_000, 300_000, 300_000]],
])("preserves the announce retry schedule through attempt 10 at jitter draw %s", (draw, delays) => {
  const randomSpy = vi.spyOn(Math, "random").mockReturnValue(draw);
  try {
    const actual = Array.from({ length: 10 }, (_, index) => resolveAnnounceRetryDelayMs(index + 1));
    expect(actual).toEqual(delays);
  } finally {
    randomSpy.mockRestore();
  }
});

it("preserves a valid UTF-8 prefix within the frozen-result byte budget", () => {
  const result = capFrozenResultText("😀".repeat(25_601));

  expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100 * 1024);
  expect(result).not.toContain("�");
  expect(result).toContain("[truncated: frozen completion output exceeded 100KB");
});

it.each([1, 99 * 1024, 100 * 1024])("bounds a joined result with a %i-byte answer", (size) => {
  const result = joinHeldSubagentReply("early", "f".repeat(size));
  expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100 * 1024);
  expect(result.startsWith("early\n\nf")).toBe(true);
});

it("keeps a joined result that exactly fits the budget", () => {
  const answer = "f".repeat(100 * 1024 - 7);
  expect(joinHeldSubagentReply("early", answer)).toBe(`early\n\n${answer}`);
  expect(joinHeldSubagentReply("early", " early\n")).toBe("early");
});

it("gives the final answer every byte a short early reply leaves", () => {
  const result = joinHeldSubagentReply("early", "f".repeat(100 * 1024));
  expect(Buffer.byteLength(result, "utf8")).toBe(100 * 1024);
});

it("trims an oversized early reply before the final answer", () => {
  const result = joinHeldSubagentReply("e".repeat(100 * 1024), "The deploy failed.");

  expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100 * 1024);
  expect(result).toContain("[truncated: ");
  expect(result.endsWith("\n\nThe deploy failed.")).toBe(true);
});

describe("updateSubagentArchiveAtMs", () => {
  const cfg = { agents: { defaults: { subagents: { archiveAfterMinutes: 5 } } } };

  it("starts retention when a delayed result first becomes waitable", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const entry = createRunEntry({
      collect: true,
      endedAt: 2_000,
      outcome: { status: "ok" },
      completion: { required: false, resultText: "done" },
    });

    expect(updateSwarmCollectorCompletion(entry, cfg, { entry: undefined })).toBe(true);
    expect(entry).toMatchObject({ completion: { capturedAt: 10_000 }, archiveAtMs: 310_000 });
    vi.useRealTimers();
  });

  it("clears stale deadlines from active, paused, persistent, and retained runs", () => {
    for (const overrides of [
      { cleanup: "delete" as const },
      { collect: true },
      { cleanup: "delete" as const, pauseReason: "sessions_yield" as const, endedAt: 2_000 },
      { cleanup: "keep" as const, endedAt: 2_000 },
      { collect: true, spawnMode: "session" as const, endedAt: 2_000 },
    ]) {
      const entry = createRunEntry({ ...overrides, archiveAtMs: 10_000 });
      expect(updateSubagentArchiveAtMs(entry, cfg)).toBe(true);
      expect(entry.archiveAtMs).toBeUndefined();
    }
  });

  it("never arms retention when archiveAfterMinutes is zero", () => {
    for (const collect of [false, true]) {
      const entry = createRunEntry({
        cleanup: "delete",
        collect,
        endedAt: 2_000,
        archiveAtMs: 10_000,
      });

      expect(
        updateSubagentArchiveAtMs(entry, {
          agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
        }),
      ).toBe(true);
      expect(entry.archiveAtMs).toBeUndefined();
    }
  });
});

describe("safeRemoveAttachmentsDir", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(() => vi.unstubAllEnvs());

  it("records cleanup failures even when callers do not inspect the result", async () => {
    using log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    await expect(
      safeRemoveAttachmentsDir(createRunEntry({ attachmentId: "invalid" })),
    ).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        "Subagent attachment cleanup failed (run-1): Error: invalid subagent attachment identity",
      ),
    );
  });

  it("removes only the generated directory under the host-owned root", async () => {
    const stateDir = tempDirs.make("openclaw-attachment-state-");
    const attachmentId = "2d4a8398-4d5a-4c20-9c16-0a5f6627cf92";
    const childSessionKey = "agent:main:subagent:child";
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const attachmentDir = path.join(
      resolveSubagentSessionAttachmentRootDir({
        agentId: "main",
        childSessionKey,
      }),
      attachmentId,
    );
    const siblingDir = path.join(stateDir, "attachments", "subagents", "main", "sibling");
    await fs.mkdir(attachmentDir, { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(path.join(attachmentDir, "staged.txt"), "staged");

    await expect(
      safeRemoveAttachmentsDir(createRunEntry({ attachmentId, childSessionKey })),
    ).resolves.toBe(true);
    await expect(fs.access(attachmentDir)).rejects.toHaveProperty("code", "ENOENT");
    await expect(
      safeRemoveAttachmentsDir(createRunEntry({ attachmentId, childSessionKey })),
    ).resolves.toBe(true);
    await fs.access(siblingDir);
  });

  it("retires a legacy child directory record without traversing it", async () => {
    const rootDir = tempDirs.make("openclaw-legacy-attachment-");
    const childDir = path.join(rootDir, "run-legacy");
    const siblingDir = path.join(rootDir, "run-other");
    await fs.mkdir(childDir, { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(path.join(childDir, "staged.txt"), "staged");
    await fs.writeFile(path.join(siblingDir, "keep.txt"), "keep");

    // No attachmentId: a record persisted before the Gateway-owned store. Its legacy
    // paths are untrusted and are retired without any traversal (upstream #146600).
    await expect(
      safeRemoveAttachmentsDir(
        createRunEntry({ attachmentsRootDir: rootDir, attachmentsDir: childDir }),
      ),
    ).resolves.toBe(true);
    await expect(fs.readFile(path.join(childDir, "staged.txt"), "utf8")).resolves.toBe("staged");
    await expect(fs.readFile(path.join(siblingDir, "keep.txt"), "utf8")).resolves.toBe("keep");
  });

  it("never traverses a legacy child resolved outside its recorded root", async () => {
    const rootDir = tempDirs.make("openclaw-legacy-root-");
    const outsideDir = tempDirs.make("openclaw-legacy-outside-");
    const sentinel = path.join(outsideDir, "sentinel.txt");
    await fs.writeFile(sentinel, "must-survive");
    // Legacy paths are retired without traversal, so an absolute escape can never reach disk.
    await expect(
      safeRemoveAttachmentsDir(
        createRunEntry({ attachmentsRootDir: rootDir, attachmentsDir: outsideDir }),
      ),
    ).resolves.toBe(true);
    await expect(fs.readFile(sentinel, "utf8")).resolves.toBe("must-survive");
    await expect(fs.readdir(outsideDir)).resolves.toEqual(["sentinel.txt"]);
  });

  it("ignores legacy workspace paths through an external symlink", async () => {
    const workspaceDir = tempDirs.make("openclaw-attachment-root-");
    const externalDir = tempDirs.make("openclaw-attachment-external-");
    const relDir = ".openclaw/attachments/run-1";
    const externalSentinel = path.join(externalDir, "sentinel.txt");
    await fs.mkdir(path.join(workspaceDir, ".openclaw"));
    await fs.writeFile(externalSentinel, "must-survive");
    await fs.symlink(externalDir, path.join(workspaceDir, ".openclaw", "attachments"));

    await expect(
      safeRemoveAttachmentsDir(
        createRunEntry({ attachmentsRootDir: workspaceDir, attachmentsDir: relDir }),
      ),
    ).resolves.toBe(true);
    await expect(fs.readFile(externalSentinel, "utf8")).resolves.toBe("must-survive");
    await expect(fs.readdir(externalDir)).resolves.toEqual(["sentinel.txt"]);
  });
});
