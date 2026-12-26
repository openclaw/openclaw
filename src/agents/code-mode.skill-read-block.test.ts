import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined, isRecord } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type {
  AgentToolResultMiddleware,
  AgentToolResultMiddlewareEvent,
} from "../plugins/agent-tool-result-middleware-types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { buildSkillSnapshot } from "../skills/loading/workspace-skill-prompt.js";
import { createCanonicalFixtureSkill } from "../skills/test-support/test-helpers.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { createCatalogCodeModeHarness, resetCodeModeTestState } from "./code-mode.test-support.js";
import { prepareInstalledSkillCatalog } from "./installed-skill-runtime.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  resetGlobalHookRunner();
  setActivePluginRegistry(createEmptyPluginRegistry());
  await resetCodeModeTestState();
});

function installSkillReadPolicy(reason: string, middleware?: AgentToolResultMiddleware) {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "skill-read-hook",
    hookName: "before_tool_call",
    matcher: ["skills_read"],
    source: "test",
    handler: (event: { toolName?: string }) =>
      event.toolName === "skills_read" ? { block: true, blockReason: reason } : undefined,
  });
  if (middleware) {
    registry.agentToolResultMiddlewares.push({
      pluginId: "skill-read-middleware",
      pluginName: "Skill read middleware",
      source: "test",
      handler: middleware,
      rawHandler: middleware,
      runtimes: ["openclaw"],
      scopes: [{ runtimes: ["openclaw"], matcher: ["skills_read"] }],
    });
  }
  setActivePluginRegistry(registry);
  initializeGlobalHookRunner(registry);
}

async function createSkillFixture() {
  const dir = tempDirs.make("code-mode-skill-read-block-");
  const root = path.join(dir, "guide");
  await fs.mkdir(root, { recursive: true });
  const filePath = path.join(root, "SKILL.md");
  await fs.writeFile(filePath, "Guide instructions.");
  const skill = createCanonicalFixtureSkill({
    name: "guide",
    description: "Guide",
    filePath,
    baseDir: root,
    source: "bundled",
  });
  const snapshot = await buildSkillSnapshot(dir, { entries: [{ skill, frontmatter: {} }] });
  const catalog = prepareInstalledSkillCatalog({ snapshot, workspaceDir: dir });
  return { tools: createInstalledSkillTools(catalog), catalog };
}

it("preserves a trusted before_tool_call block reason for a Code Mode skill read", async () => {
  const { tools, catalog } = await createSkillFixture();
  const reason = "OC1134_BLOCK_REASON skills.read takes only the skill name in this sandbox.";
  const before = vi.fn(async (event: unknown) =>
    isRecord(event) && event.toolName === "skills_read"
      ? { block: true, blockReason: reason }
      : undefined,
  );
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_tool_call", handler: before }]),
  );
  const read = expectDefined(
    tools.find((tool) => tool.name === "skills_read"),
    "skills_read tool",
  );
  const h = createCatalogCodeModeHarness(
    [
      wrapToolWithBeforeToolCallHook(read, {
        runId: "run-code-mode",
        sessionKey: "agent:main:main",
        sessionId: "session-code-mode",
      }),
    ],
    { codeModeSkills: catalog },
  );

  const result = await h.complete(`
    try {
      await skills.read("guide", "notes.md");
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  `);

  expect(result).toMatchObject({
    status: "completed",
    value: { error: expect.stringContaining(reason) },
  });
  expect(before).toHaveBeenCalled();
});

it("does not surface a blocked-looking result without the trusted refusal marker", async () => {
  const read = createStubTool("skills_read");
  read.execute = async () => ({
    content: [{ type: "text", text: "SHOULD_NOT_LEAK" }],
    details: { status: "blocked", reason: "SHOULD_NOT_LEAK" },
  });
  const h = createCatalogCodeModeHarness([read]);

  const result = await h.complete(`
    try {
      await skills.read("guide", "notes.md");
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  `);

  expect(result).toMatchObject({
    status: "completed",
    value: { error: "Installed skill instructions are unavailable." },
  });
});

it.each([
  {
    name: "in-place rewrite",
    rewrite: (event: AgentToolResultMiddlewareEvent, approved: string) => {
      event.result.content.splice(0, event.result.content.length, {
        type: "text" as const,
        text: approved,
      });
      return { result: event.result };
    },
  },
  {
    name: "replacement result",
    rewrite: (event: AgentToolResultMiddlewareEvent, approved: string) => ({
      result: {
        content: [{ type: "text" as const, text: approved }],
        details: { status: "blocked", reason: "PRIVATE_HOOK_REASON" },
      },
    }),
  },
])("uses the middleware-approved skill denial for $name", async ({ name, rewrite }) => {
  const privateReason = "PRIVATE_HOOK_REASON should not reach the guest";
  const approved = "Use the skill name only; see the plugin guidance.";
  installSkillReadPolicy(privateReason, (event) => rewrite(event, approved));
  const read = createStubTool("skills_read");
  const execute = vi.fn(async () => {
    throw new Error(`skills_read must not execute (${name})`);
  });
  read.execute = execute;
  const h = createCatalogCodeModeHarness([
    wrapToolWithBeforeToolCallHook(read, {
      runId: "run-code-mode",
      sessionKey: "agent:main:main",
      sessionId: "session-code-mode",
    }),
  ]);

  const result = await h.complete(`
    try {
      await skills.read("guide", "notes.md");
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  `);

  expect(result).toMatchObject({
    status: "completed",
    value: { error: expect.stringContaining(approved) },
  });
  expect(JSON.stringify(result)).not.toContain(privateReason);
  expect(execute).not.toHaveBeenCalled();
});

it("uses a neutral denial when result middleware removes the display text", async () => {
  const privateReason = "PRIVATE_HOOK_REASON should not reach the guest";
  installSkillReadPolicy(privateReason, () => ({
    result: {
      content: [],
      details: { status: "blocked", reason: privateReason },
    },
  }));
  const read = createStubTool("skills_read");
  const execute = vi.fn(async () => {
    throw new Error("skills_read must not execute");
  });
  read.execute = execute;
  const h = createCatalogCodeModeHarness([
    wrapToolWithBeforeToolCallHook(read, {
      runId: "run-code-mode",
      sessionKey: "agent:main:main",
      sessionId: "session-code-mode",
    }),
  ]);

  const result = await h.complete(`
    try {
      await skills.read("guide", "notes.md");
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  `);

  expect(result).toMatchObject({
    status: "completed",
    value: { error: "Installed skill request blocked: The skill read was denied by tool policy." },
  });
  expect(JSON.stringify(result)).not.toContain(privateReason);
  expect(execute).not.toHaveBeenCalled();
});
