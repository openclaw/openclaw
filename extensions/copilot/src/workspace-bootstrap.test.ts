import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentHarnessAttemptParamsV2 as Attempt } from "openclaw/plugin-sdk/agent-harness-runtime";
import * as harnessRuntime from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCopilotTestHostCapabilities } from "./host-capability.test-support.js";
import { loadCopilotWorkspaceInstructions } from "./workspace-bootstrap.js";

function makeAttempt(workspaceDir: string | undefined): Attempt {
  return { agentId: "agent-1", sessionId: "session-1", workspaceDir } as unknown as Attempt;
}

let workspaceDir: string;

const write = (name: string, content: string) => writeFile(path.join(workspaceDir, name), content);
const load = (source: string | undefined, effectiveWorkspaceDir = source) =>
  loadCopilotWorkspaceInstructions({ attempt: makeAttempt(source), effectiveWorkspaceDir });

beforeEach(async () => {
  workspaceDir = await mkdtemp(path.join(tmpdir(), "copilot-bootstrap-"));
});

afterEach(() => rm(workspaceDir, { force: true, recursive: true }));

it("returns undefined instructions when workspaceDir is missing", async () => {
  await expect(load(undefined)).resolves.toBeUndefined();
});

it("orders persona context and excludes natively owned AGENTS.md", async () => {
  await write("AGENTS.md", "Follow AGENTS guidance.");
  await write("USER.md", "USER body");
  await write("SOUL.md", "SOUL body");
  const instructions = (await load(workspaceDir)) ?? "";
  expect(instructions).toContain("SOUL body");
  expect(instructions.indexOf("SOUL body")).toBeLessThan(instructions.indexOf("USER body"));
  expect(instructions).toContain(`## ${path.join(workspaceDir, "SOUL.md")}`);
  expect(instructions).toContain(`## ${path.join(workspaceDir, "USER.md")}`);
  expect(instructions).not.toContain("Follow AGENTS guidance.");
  expect(instructions).toContain("so AGENTS.md is not repeated here.");
});

it("includes a shared AGENTS.md that the SDK cannot discover", async () => {
  await write("AGENTS.md", "Workspace rules.");
  const sharedAgentsDir = await mkdtemp(path.join(tmpdir(), "copilot-shared-agents-"));
  try {
    await writeFile(path.join(sharedAgentsDir, "AGENTS.md"), "Shared rules.");
    const result = await loadCopilotWorkspaceInstructions({
      attempt: {
        ...makeAttempt(workspaceDir),
        config: { agents: { entries: { "agent-1": { sharedAgentsDir } } } },
      },
      effectiveWorkspaceDir: workspaceDir,
    });
    expect(result).toContain("Shared rules.");
    expect(result).toContain("workspace AGENTS.md overrides them");
    expect(result).toContain("so the workspace AGENTS.md is not repeated here.");
    expect(result).not.toContain("Workspace rules.");
  } finally {
    await rm(sharedAgentsDir, { force: true, recursive: true });
  }
});

it("excludes native AGENTS.md and renders missing SOUL context", async () => {
  await write("AGENTS.md", "Follow AGENTS guidance.");
  const result = await load(workspaceDir);
  for (const text of ["[MISSING] Expected at:", "SOUL.md"]) {
    expect(result).toContain(text);
  }
  expect(result).not.toContain("Follow AGENTS guidance.");
});

it("rewrites rendered context paths from host workspace to sandbox workspace when effective differs", async () => {
  const sandboxDir = path.join(tmpdir(), "copilot-rendered-sandbox");
  await write("SOUL.md", "Soul voice from host.");
  const result = await load(workspaceDir, sandboxDir);
  expect(result).toContain("Soul voice from host.");
  expect(result).toContain(`## ${path.join(sandboxDir, "SOUL.md")}`);
  const headerLines = (result ?? "").split("\n").filter((line) => line.startsWith("## "));
  expect(headerLines.length).toBeGreaterThan(0);
  for (const line of headerLines) {
    expect(line).not.toContain(workspaceDir);
  }
});

it("forwards the exact host capability while preserving rendered workspace context", async () => {
  await write("SOUL.md", "Bound workspace persona.");
  const prepare = vi.spyOn(harnessRuntime, "prepareAgentWorkspaceContext");
  const attempt = {
    ...makeAttempt(workspaceDir),
    hostCapabilities: createCopilotTestHostCapabilities(),
  };
  const result = await loadCopilotWorkspaceInstructions({
    attempt,
    effectiveWorkspaceDir: workspaceDir,
  });
  expect(result).toContain("Bound workspace persona.");
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: "full",
      workspaceDir,
      hostCapabilities: attempt.hostCapabilities,
    }),
  );
  prepare.mockRestore();
});
