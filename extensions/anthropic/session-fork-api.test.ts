import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { forkClaudeSessionAtCheckpoint } from "./session-fork-api.js";

const homes = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

async function forkFixture() {
  const workspaceDir = homes.make("claude-fork-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", workspaceDir);
  vi.stubEnv("CLAUDE_CODE_PROJECT_DIR_NAME", "fixture");
  const project = path.join(workspaceDir, "projects", "fixture");
  await fs.mkdir(project, { recursive: true });
  const sessionId = randomUUID();
  const first = randomUUID();
  const checkpointId = randomUUID();
  const rows = [
    { type: "user", uuid: first, parentUuid: null, message: { role: "user", content: "first" } },
    // A native row absent from getSessionMessages()'s visible transcript projection.
    {
      type: "user",
      uuid: checkpointId,
      parentUuid: first,
      isMeta: true,
      message: { role: "user", content: "kept pin" },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      parentUuid: checkpointId,
      message: { role: "assistant", content: "later mutable tail" },
    },
  ];
  const source = rows.map((row) => JSON.stringify({ ...row, sessionId })).join("\n") + "\n";
  const file = path.join(project, `${sessionId}.jsonl`);
  await fs.writeFile(file, source);
  return { file, source, project, first, params: { sessionId, checkpointId, workspaceDir } };
}

it("returns the remapped terminal native row without copying the later tail", async () => {
  const { params, source, project, file, first } = await forkFixture();
  const fork = await forkClaudeSessionAtCheckpoint(params);
  expect.assert(fork);
  expect(fork.sessionId).not.toBe(params.sessionId);
  expect(fork.resumeCheckpointId).not.toBe(params.checkpointId);
  const contents = await fs.readFile(path.join(project, `${fork.sessionId}.jsonl`), "utf8");
  const kept = contents
    .trimEnd()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter((row) => isRecord(row) && row.forkedFrom);
  expect(kept).toMatchObject([
    { forkedFrom: { sessionId: params.sessionId, messageUuid: first } },
    {
      sessionId: fork.sessionId,
      uuid: fork.resumeCheckpointId,
      message: { content: "kept pin" },
      forkedFrom: { sessionId: params.sessionId, messageUuid: params.checkpointId },
    },
  ]);
  expect(await fs.readFile(file, "utf8")).toBe(source);
});

it("distinguishes a missing pin or source from an empty, unreadable-as-a-session source", async () => {
  const { file, params } = await forkFixture();
  await expect(
    forkClaudeSessionAtCheckpoint({ ...params, checkpointId: randomUUID() }),
  ).resolves.toBeUndefined();
  await fs.truncate(file);
  await expect(forkClaudeSessionAtCheckpoint(params)).rejects.toThrow(
    "not found in project directory",
  );
  await fs.unlink(file);
  await expect(forkClaudeSessionAtCheckpoint(params)).resolves.toBeUndefined();
});
