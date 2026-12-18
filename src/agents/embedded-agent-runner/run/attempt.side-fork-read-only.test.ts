import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { resolveInternalSessionEffectsIdentity } from "../../../config/sessions/internal-session-key.js";
import { listReadOnlyCoreToolIds } from "../../core-tool-facts.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";

const { hoisted, runAttempt, tempPaths } = useContextEngineAttemptHarness(
  "agent:main:side-fork-read-only",
);

function createTool(name: string, execute: AnyAgentTool["execute"]): AnyAgentTool {
  return { name, label: name, description: name, execute, parameters: Type.Object({}) };
}

function sessionTool(name: string) {
  return expectDefined(
    (
      (hoisted.createAgentSessionMock.mock.calls.at(-1)?.[0].customTools ?? []) as AnyAgentTool[]
    ).find((tool) => tool.name === name),
    `expected ${name}`,
  );
}

const text = (value: unknown) => JSON.stringify(value);
const NO_TASK_NOTE =
  "Do not continue, resume, or complete any unfinished task from the conversation.";

it("refuses a forced write in a /btw fork with the no-task note and leaves the file unchanged", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-btw-read-only-"));
  tempPaths.push(dir);
  const target = path.join(dir, "notes.txt");
  await fs.writeFile(target, "original\n");
  const read = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "ok" }],
    details: {},
  }));
  const pluginOrMcp = vi.fn(async () => ({ content: [], details: {} }));
  hoisted.createOpenClawCodingToolsMock.mockReturnValue([
    createTool("write", async () => {
      await fs.writeFile(target, "changed by the fork\n");
      return { content: [{ type: "text" as const, text: "wrote" }], details: {} };
    }),
    createTool("read", read),
    createTool("acme_lookup", pluginOrMcp),
    createTool("mcp__docs__search", pluginOrMcp),
  ]);
  const session = resolveInternalSessionEffectsIdentity({ agentId: "main", runId: "btw-fork" });
  const results: Record<string, unknown> = {};
  await runAttempt({
    sessionKey: session.sessionKey,
    sessionPrompt: async () => {
      for (const name of ["write", "read", "acme_lookup", "mcp__docs__search"]) {
        results[name] = await sessionTool(name).execute(`forced-${name}`, {});
      }
    },
    attemptOverrides: {
      disableTools: false,
      disableToolSearch: true,
      sessionId: session.sessionId,
      sessionPersistence: "detached",
      toolExecutionAllow: listReadOnlyCoreToolIds(),
      sessionForkRequest: {
        ownOutputLimit: false,
        toolRefusalNote: NO_TASK_NOTE,
      },
      inputProvenance: {
        kind: "internal_system",
        sourceTool: "session_fork",
        sourceSessionKey: "agent:main:main",
      },
      disableTrajectory: true,
      verboseLevel: "off",
      trigger: "user",
    },
  });
  expect(text(results.write)).toContain("write is not available in this background run.");
  expect(text(results.write)).toContain(
    "Do not continue, resume, or complete any unfinished task from the conversation.",
  );
  expect(await fs.readFile(target, "utf8")).toBe("original\n");
  expect(read).toHaveBeenCalledTimes(1);
  for (const name of ["acme_lookup", "mcp__docs__search"]) {
    expect(text(results[name])).toContain(`${name} is not available in this background run.`);
  }
  expect(pluginOrMcp).not.toHaveBeenCalled();
});
