import assert from "node:assert/strict";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CliBackendConfig } from "../../plugins/cli-backend.types.js";
import { resolvePluginSetupCliBackend } from "../../plugins/setup-registry.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import { createCliRunnerPrepareFixture } from "../cli-runner.test-helpers.js";
import { makeRunAgentAttemptParams } from "../command/attempt-execution.cli.test-support.js";
import { buildCommonCommandRunParams } from "../command/attempt-run-params.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
} from "./execute.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";
import type { RunCliAgentParams } from "./types.js";

const modelId = "gemini-3.1-pro-preview";
const caller = "  Caller instructions stay.\nExactly.  ";
const message = "Current user turn.";
let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;
let carrier: Partial<CliBackendConfig>;

beforeEach(() => {
  carrier = {};
  const { backend, pluginId } = expectDefined(
    resolvePluginSetupCliBackend({ backend: "google-gemini-cli" }),
    "registered Gemini CLI backend",
  );
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        ...backend,
        pluginId,
        config: { ...backend.config, command: process.execPath, ...carrier },
        // Replace only native account/process preparation; retain the registered config and host flow.
        runtimeArtifact: undefined,
        autoSelectAuthProfile: false,
        bundleMcp: false,
        prepareExecution: async () => ({ env: {}, isolatedCompletionEnforced: true }),
      },
    ],
  });
  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
    getActiveMcpLoopbackRuntime: () => undefined,
    resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
    getCliLiveSessionGeneration: () => undefined,
    loadManifestModelCatalog: () => [],
  });
  fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
  supervisorSpawnMock.mockReset();
});

afterEach(async () => {
  await fixture.cleanup();
  clearRuntimeConfigSnapshot();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
});

async function prepareTurn(
  automatic: boolean,
  instructions = caller,
  overrides: Partial<RunCliAgentParams> = {},
) {
  const { dir, sessionTarget } = fixture.session;
  const config: OpenClawConfig = {
    agents: {
      defaults: { workspace: dir, modelProfile: "openclaw/gpt-5" },
      entries: { main: { modelProfile: automatic ? "auto" : undefined } },
    },
    plugins: { enabled: false },
    session: { store: sessionTarget.storePath },
  };
  setRuntimeConfigSnapshot(config);
  const params = makeRunAgentAttemptParams({
    cfg: config,
    providerOverride: "google",
    modelOverride: modelId,
    agentDir: dir,
    sessionEntry: { sessionId: "profile-gemini", updatedAt: 1 },
    sessionKey: sessionTarget.sessionKey,
    workspaceDir: dir,
    opts: { message, extraSystemPrompt: instructions },
  });
  const selected = prepareCandidateModelProfile({
    config,
    agentId: params.sessionAgentId,
    provider: "google",
    modelId,
    wireModelId: modelId,
    runtime: "google-gemini-cli",
  });
  params.preparedModelProfile = selected;
  expect(selected.modelProfile.resolved.profileId).toBe(
    automatic ? "openclaw/base" : "openclaw/gpt-5",
  );
  const common = buildCommonCommandRunParams(params, {
    disableTools: false,
    bootstrapPromptWarningSignaturesSeen: [],
  });
  expect(common).toHaveProperty("preparedModelProfile", selected);
  expect(common.extraSystemPrompt).toBe(instructions);
  return fixture.prepare({
    ...common,
    // The command fixture carries diagnostic authority; let the CLI fixture own
    // real admission until its preparation and execution have both settled.
    preparedRunAdmission: undefined,
    prompt: message,
    config,
    provider: "google-gemini-cli",
    modelProvider: "google",
    model: modelId,
    sessionTarget,
    skillsSnapshot: { prompt: "", skills: [] },
    ...overrides,
  });
}

it.for([
  { automatic: false, resumed: false, markedTurn: false },
  { automatic: true, resumed: false, markedTurn: false },
  { automatic: false, resumed: true, markedTurn: false },
  { automatic: true, resumed: true, markedTurn: false },
  { automatic: false, resumed: false, markedTurn: true },
  { automatic: false, resumed: true, markedTurn: true },
])(
  "sends profile and exact caller guidance through real Gemini preparation (%j)",
  async ({ automatic, resumed, markedTurn }, { signal }) => {
    const turnInstructions = "Use the returned result only for this turn.";
    const instructions = markedTurn ? `${caller}\n\n${turnInstructions}` : caller;
    const previous = resumed ? await prepareTurn(!automatic, caller) : undefined;
    await previous?.preparedBackend.cleanup?.();
    const context = await prepareTurn(automatic, instructions, {
      ...(previous
        ? {
            cliSessionBinding: {
              sessionId: "profile-gemini",
              extraSystemPromptHash: previous.extraSystemPromptHash,
              messageToolPolicyHash: previous.messageToolPolicyHash,
              promptToolNamesHash: previous.promptToolNamesHash,
              cwdHash: previous.cwdHash,
              mcpConfigHash: previous.preparedBackend.mcpConfigHash,
              mcpResumeHash: previous.preparedBackend.mcpResumeHash,
            },
          }
        : {}),
      ...(markedTurn
        ? { extraSystemPromptTurnContext: { start: caller.length + 2, text: turnInstructions } }
        : {}),
    });
    let captured: unknown;
    supervisorSpawnMock.mockImplementationOnce(async (spawn) => {
      assert(spawn.mode === "child");
      // A real owned peer captures production-built argv without loading Gemini or making inference calls.
      const { stdout } = await execa(
        process.execPath,
        [
          "-e",
          "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
          "--",
          ...spawn.argv.slice(1),
        ],
        {
          cwd: context.workspaceDir,
          env: {},
          extendEnv: false,
          cancelSignal: signal,
          stdin: "ignore",
        },
      );
      captured = JSON.parse(stdout);
      const result = JSON.stringify({ type: "result", status: "success", result: "ok" }) + "\n";
      spawn.onStdout?.(result);
      return createManagedRun({ ...createSuccessfulProcessExit(), stdout: result });
    });
    try {
      const reuse = context.reusableCliSession;
      expect(reuse.mode).toBe(resumed ? "reuse" : "none");
      await executePreparedCliRun(context, reuse.mode === "reuse" ? reuse.sessionId : undefined);
    } finally {
      await context.preparedBackend.cleanup?.();
    }
    assert(Array.isArray(captured));
    const prompt: unknown = captured[captured.indexOf("--prompt") + 1];
    assert(typeof prompt === "string");
    expect(captured[captured.indexOf("--model") + 1]).toBe(modelId);
    expect(captured[captured.indexOf("--approval-mode") + 1]).toBe("auto_edit");
    expect(captured.includes("--resume")).toBe(resumed);
    if (resumed) {
      expect(captured[captured.indexOf("--resume") + 1]).toBe("profile-gemini");
    }
    expect(prompt.split(caller)).toHaveLength(2);
    expect(prompt.split(message)).toHaveLength(2);
    if (markedTurn) {
      expect(prompt.split(turnInstructions)).toHaveLength(2);
      expect(prompt).toContain(
        `Current turn instructions (apply only to this turn):\n\n${turnInstructions}`,
      );
      expect(context.systemPrompt).not.toContain(turnInstructions);
      expect(prompt.indexOf(caller)).toBeLessThan(prompt.indexOf(message));
      expect(prompt.indexOf(message)).toBeLessThan(prompt.indexOf(turnInstructions));
    }
    expect(prompt).not.toContain("You are a personal assistant running inside OpenClaw.");
    expect(prompt).not.toContain("No OpenClaw tool list is injected");
    expect(prompt.split("<persona_latch>")).toHaveLength(automatic ? 1 : 2);
    expect(prompt.split("Warm, collaborative, quietly supportive teammate.")).toHaveLength(
      automatic ? 1 : 2,
    );
  },
);

it.for([
  { systemPromptArg: "--system-prompt", systemPromptWhen: "first" },
  { systemPromptFileArg: "--system-prompt-file" },
  { systemPromptFileConfigKey: "system_prompt_file" },
  { systemPromptWhen: "never" },
] satisfies Partial<CliBackendConfig>[])(
  "keeps profile and caller guidance out of the turn with a carrier or opt-out (%j)",
  async (value) => {
    carrier = value;
    const context = await prepareTurn(false, caller, {
      cliSessionId: "profile-gemini",
      cliSessionBinding: { sessionId: "profile-gemini" },
    });
    try {
      expect(context.params.prompt).not.toContain("<persona_latch>");
      expect(context.params.prompt).not.toContain(caller);
      expect(context.systemPrompt).toContain("<persona_latch>");
    } finally {
      await context.preparedBackend.cleanup?.();
    }
  },
);

it.for([
  { executionMode: "side-question" },
  { controlOperation: "compact" },
  { isolatedCompletion: true },
] satisfies Partial<RunCliAgentParams>[])(
  "does not add turn guidance to excluded execution (%j)",
  async (overrides) => {
    const context = await prepareTurn(false, caller, overrides);
    try {
      expect(context.params.prompt).not.toContain(caller);
      expect(context.params.prompt).not.toContain("<persona_latch>");
      expect(context.systemPrompt).not.toContain("<persona_latch>");
    } finally {
      await context.preparedBackend.cleanup?.();
    }
  },
);

it("preserves ordinary turn bytes when both profile guidance and caller text are empty", async () => {
  const omitted = await prepareTurn(true, "", { preparedModelProfile: undefined });
  const automatic = await prepareTurn(true, "");
  try {
    expect(automatic.params.prompt).toBe(omitted.params.prompt);
    expect(automatic.params.prompt).toContain(message);
  } finally {
    await automatic.preparedBackend.cleanup?.();
    await omitted.preparedBackend.cleanup?.();
  }
});

it("rejects unsupported profile files through actual preparation", async () => {
  const modelProfile = prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        {
          apiVersion: "agentprofiles.io/v2",
          kind: "AgentProfile",
          metadata: { namespace: "fixture", name: "file" },
          spec: {
            common: {
              behavior: {
                chat: { prompt: { instructions: { file: { path: "instructions.md" } } } },
              },
            },
          },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: "fixture/file" },
  )({
    providerId: "google",
    canonicalModelId: modelId,
    wireModelId: modelId,
    runtime: "google-gemini-cli",
    task: "chat",
  });
  await expect(
    prepareTurn(false, caller, {
      preparedModelProfile: {
        modelProfile,
        selection: { defaults: "openclaw/gpt-5" },
        policy: undefined,
      },
    }),
  ).rejects.toThrow("Model profile prompt files require a pack-local file loader.");
});
