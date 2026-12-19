import { spawn } from "node:child_process";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";

const LIVE =
  process.env.OPENCLAW_LIVE_TEST === "1" && process.env.OPENCLAW_LIVE_CLAUDE_COMPACTION === "1";
const CLAUDE_BIN = process.env.OPENCLAW_LIVE_CLAUDE_BIN?.trim() || "claude";
const CLAUDE_MODEL = process.env.OPENCLAW_LIVE_CLAUDE_MODEL?.trim() || "claude-haiku-4-5-20251001";

type ClaudeRun = { stdout: string; stderr: string; code: number | null };

async function runClaude(args: string[], cwd: string): Promise<ClaudeRun> {
  return await new Promise<ClaudeRun>((resolve, reject) => {
    const child = spawn(
      CLAUDE_BIN,
      ["-p", ...args, "--output-format", "stream-json", "--verbose", "--model", CLAUDE_MODEL],
      { cwd, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout, stderr, code });
    });
  });
}

function readSessionId(stdout: string): string {
  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const parsed: unknown = JSON.parse(line);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { session_id?: unknown }).session_id === "string"
    ) {
      return (parsed as { session_id: string }).session_id;
    }
  }
  throw new Error("live claude run produced no session_id");
}

function lifecycleEvents(stdout: string) {
  const backend = buildAnthropicCliBackend();
  const ctx = { backendId: backend.id, backend: backend.config };
  return stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => backend.parseJsonlLifecycleEvent?.(line, ctx) ?? null)
    .filter((event) => event !== null);
}

describe.skipIf(!LIVE)("claude cli native compaction records", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("maps a real compaction to lifecycle start and end events", async () => {
    const cwd = tempDirs.make("openclaw-claude-compaction-live-");
    const seed = await runClaude(["Reply with exactly: ok"], cwd);
    expect(seed.code, `seed run failed: ${seed.stderr}`).toBe(0);
    const sessionId = readSessionId(seed.stdout);
    expect(lifecycleEvents(seed.stdout)).toEqual([]);

    const compaction = await runClaude(["/compact", "--resume", sessionId], cwd);
    expect(compaction.code, `compaction run failed: ${compaction.stderr}`).toBe(0);

    expect(lifecycleEvents(compaction.stdout)).toEqual([
      { kind: "compaction", phase: "start" },
      { kind: "compaction", phase: "end", completed: true },
    ]);
  }, 600_000);
});
