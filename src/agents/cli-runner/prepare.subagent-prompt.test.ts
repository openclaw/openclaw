import { afterEach, beforeEach, expect, it } from "vitest";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
} from "../cli-runner.test-helpers.js";
import { buildSubagentSpawnEnvelope } from "../subagents/spawn/subagent-system-prompt.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

beforeEach(() => {
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [buildDefaultTestCliBackend()],
  });
  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
    resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
    prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
    loadManifestModelCatalog: () => [],
  });
  fixture = createCliRunnerPrepareFixture((params) =>
    prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params }),
  );
});

afterEach(async () => {
  await fixture.cleanup();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
});

it.each(["run", "session"] as const)(
  "keeps a %s helper's system prompt across spawn, wakes and parent messages",
  async (spawnMode) => {
    const sessionKey = "agent:main:subagent:child";
    const envelope = buildSubagentSpawnEnvelope({
      completionMode: spawnMode === "session" ? "thread-direct" : "announce",
      spawnMode,
      task: "task",
      childSessionKey: sessionKey,
    });
    const turn = async (params: Parameters<typeof fixture.prepare>[0]) => {
      const context = await fixture.prepare({ sessionKey, messageChannel: "webchat", ...params });
      await context.preparedBackend.cleanup?.();
      return { systemPrompt: context.systemPrompt, extraHash: context.extraSystemPromptHash };
    };

    const spawn = await turn({
      extraSystemPrompt: envelope.systemPrompt.trimEnd(),
      ownerNumbers: ["+15550001"],
    });
    const later = [];
    const rows: Array<{ trigger: "event" | "user"; ownerNumbers?: string[] }> = [
      { trigger: "event" },
      { trigger: "event", ownerNumbers: [] },
      { trigger: "user", ownerNumbers: ["+15550001"] },
      { trigger: "event" },
      { trigger: "user" },
      { trigger: "event", ownerNumbers: ["+15550002"] },
      { trigger: "user", ownerNumbers: [] },
      { trigger: "event" },
    ];
    for (const params of rows) {
      later.push(await turn(params));
    }

    expect(later).toEqual(Array.from({ length: 8 }, () => spawn));
    expect(spawn.systemPrompt.match(/^# Subagent Context$/gm)).toHaveLength(1);
    expect(spawn.systemPrompt).not.toContain("## Authorized Senders");
    expect(spawn.systemPrompt).not.toContain("This session may end once you finish");
    expect(envelope.message.includes("This session may end once you finish; that is normal.")).toBe(
      spawnMode === "run",
    );
  },
);
