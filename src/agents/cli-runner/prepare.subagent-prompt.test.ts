// A CLI helper's system prompt comes from its session, so background wakes keep the spawn turn's prompt.
import { afterEach, beforeEach, expect, it } from "vitest";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
} from "../cli-runner.test-helpers.js";
import {
  addSubagentRunForTests,
  resetSubagentRegistryForTests,
} from "../subagents/registry/subagent-registry.test-helpers.js";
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
  await resetSubagentRegistryForTests({ persist: false });
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
});

it("keeps a helper's system prompt on background wakes without owners", async () => {
  const sessionKey = "agent:main:subagent:child";
  const { systemPrompt: standing } = buildSubagentSpawnEnvelope({
    completionMode: "announce",
    spawnMode: "run",
    task: "task",
    childSessionKey: sessionKey,
  });
  const turn = async (params: Parameters<typeof fixture.prepare>[0]) => {
    const context = await fixture.prepare({ sessionKey, messageChannel: "webchat", ...params });
    await context.preparedBackend.cleanup?.();
    return context.systemPrompt;
  };

  // Producers may trim the envelope; it still renders once.
  const spawn = await turn({ extraSystemPrompt: standing.trimEnd(), ownerNumbers: ["+15550001"] });
  const wake = await turn({ trigger: "event" });
  // A parent's sessions_send registers its follow-up run in session mode.
  await addSubagentRunForTests({ runId: "send-1", childSessionKey: sessionKey, spawnMode: "session" });
  const secondWake = await turn({ trigger: "event", ownerNumbers: [] });

  expect(wake).toBe(spawn);
  expect(secondWake).toBe(spawn);
  expect(spawn.match(/^# Subagent Context$/gm)).toHaveLength(1);
  expect(spawn).not.toContain("## Authorized Senders");
});
