import fs from "node:fs/promises";
import path from "node:path";
import { expectCollected, useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCodexWorkspaceModelContext,
  readCodexWorkspaceSessionMeta,
  type CodexClientWorkspaceState,
} from "./client-workspace-state.js";
import type { CodexAppServerClient } from "./client.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const threadId = "native-thread";
// The bound rollout path means the reader never asks the app-server for one.
const client = {} as CodexAppServerClient;

const line = (type: string, payload: unknown) => `${JSON.stringify({ type, payload })}\n`;
const worldState = (full: boolean, state: Record<string, unknown>) =>
  line("world_state", { full, state });

function workspaceState(): CodexClientWorkspaceState {
  return {
    closed: false,
    sessionMetadata: new Map(),
    modelContextScans: new Map(),
    workspaceReferences: new Map(),
  };
}

it("releases old rollout metadata after the byte budget fills on a live client", async () => {
  const sessionsRoot = tempDirs.make("codex-metadata-residency-");
  const state = workspaceState();
  const read = (id: string) =>
    readCodexWorkspaceSessionMeta(client, state, sessionsRoot, path.join(sessionsRoot, id), id, 64);
  const older: WeakRef<object>[] = [];
  for (let index = 0; index < 6; index++) {
    const id = `thread-${index}`;
    await fs.writeFile(
      path.join(sessionsRoot, id),
      line("session_meta", { id, dynamic_tools: [{ name: id, description: id.repeat(112_500) }] }),
    );
    const metadata = await read(id);
    if (index < 2) {
      older.push(new WeakRef(metadata));
    }
  }

  const newest = await read("thread-5");
  await expectCollected(...older);
  expect(await read("thread-5")).toBe(newest);
  await expect(read("thread-0")).resolves.toMatchObject({ id: "thread-0" });
});

describe("readCodexWorkspaceModelContext", () => {
  it("follows Codex's recorded base instructions and current AGENTS.md across appends", async () => {
    const sessionsRoot = tempDirs.make("codex-model-context-");
    const rolloutPath = path.join(sessionsRoot, "rollout.jsonl");
    const output = line("response_item", {
      type: "function_call_output",
      output: "x".repeat(150_000),
    });
    await fs.writeFile(
      rolloutPath,
      line("session_meta", {
        id: threadId,
        base_instructions: { text: "Base policy.", provenance: { type: "custom" } },
      }) +
        output +
        // A nested "world_state" string inside a message must not count as a record.
        line("response_item", { type: "message", content: [{ text: '"type":"world_state"' }] }) +
        worldState(true, { agents_md: { directory: "/workspace", text: "Use tabs." } }) +
        worldState(false, { agents_md: { text: "Use spaces." } }) +
        // Codex may still be writing the last record when the turn settles.
        '{"type":"world_state","payload":{"full":true,',
    );
    const state = workspaceState();
    const read = () =>
      readCodexWorkspaceModelContext(client, state, sessionsRoot, rolloutPath, threadId, 8);

    const decode = vi.spyOn(Buffer.prototype, "toString");
    try {
      await expect(read()).resolves.toEqual({
        baseInstructions: "Base policy.",
        agentsMd: { directory: "/workspace", text: "Use spaces." },
      });
      expect(decode.mock.results.map(({ value }) => value)).not.toContain(output.slice(0, -1));
    } finally {
      decode.mockRestore();
    }

    await fs.appendFile(
      rolloutPath,
      '"state":{"agents_md":{"directory":"/workspace","text":"Rewritten."}}}}\n' +
        line("compacted", { message: "" }),
    );
    // A compaction drops the baseline until Codex records the next full world state.
    await expect(read()).resolves.toEqual({ baseInstructions: "Base policy." });

    await fs.appendFile(
      rolloutPath,
      worldState(true, { agents_md: { directory: null, text: null } }) +
        worldState(false, { agents_md: { directory: "/workspace", text: "Back again." } }) +
        line("event_msg", { type: "compacted" }) +
        line("response_item", { type: "thread_rolled_back" }),
    );
    await expect(read()).resolves.toEqual({
      baseInstructions: "Base policy.",
      agentsMd: { directory: "/workspace", text: "Back again." },
    });

    const replacement = `${rolloutPath}.replacement`;
    await fs.writeFile(
      replacement,
      line("session_meta", { id: threadId }) +
        worldState(true, { agents_md: { text: "Replacement rules." } }) +
        line("response_item", { type: "message", text: "x".repeat(output.length * 2) }),
    );
    await fs.rename(replacement, rolloutPath);
    await expect(read()).resolves.toMatchObject({ agentsMd: { text: "Replacement rules." } });
  });

  it("drops AGENTS.md after a thread rollback and recovers from an abandoned scan", async () => {
    const sessionsRoot = tempDirs.make("codex-model-context-rollback-");
    const rolloutPath = path.join(sessionsRoot, "rollout.jsonl");
    const meta = line("session_meta", { id: threadId, base_instructions: { text: "Base." } });
    await fs.writeFile(
      rolloutPath,
      meta +
        worldState(true, { agents_md: { directory: "/workspace", text: "Old rules." } }) +
        worldState(false, { agents_md: { text: "Rolled-back rules." } }),
    );
    const state = workspaceState();
    const read = (signal?: AbortSignal) =>
      readCodexWorkspaceModelContext(client, state, sessionsRoot, rolloutPath, threadId, 8, signal);

    // An abandoned read reports nothing; the next read still sees the full history.
    await expect(read(AbortSignal.abort())).rejects.toThrow();
    await expect(read()).resolves.toMatchObject({ agentsMd: { text: "Rolled-back rules." } });

    // Codex replays without the dropped turn's patch; never report the discarded text.
    await fs.appendFile(
      rolloutPath,
      line("event_msg", { type: "thread_rolled_back", num_turns: 1 }),
    );
    await expect(read()).resolves.toEqual({ baseInstructions: "Base." });
  });
});
