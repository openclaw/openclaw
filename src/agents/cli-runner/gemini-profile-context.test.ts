import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { buildContextReply } from "../../auto-reply/reply/commands-context-report.js";
import { commandFixture } from "../../auto-reply/reply/commands-handler-fixture.test-support.js";
import { prepareSessionUsageUpdate } from "../../auto-reply/reply/session-usage.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { loadSessionEntry, patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { projectSessionEntryUsageUpdate } from "../../config/sessions/session-entry-usage.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CliBackendConfig } from "../../plugins/cli-backend.types.js";
import { resolvePluginSetupCliBackend } from "../../plugins/setup-registry.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import { createCliRunnerPrepareFixture } from "../cli-runner.test-helpers.js";
import { makeRunAgentAttemptParams } from "../command/attempt-execution.cli.test-support.js";
import { buildCommonCommandRunParams } from "../command/attempt-run-params.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import { removeSpillFiles, writePrivateTempFile } from "../sessions/tools/private-temp-file.js";
import { buildCliRunResult, buildCliSessionBinding } from "./cli-run-settlement.js";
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
import { prepareCliRunTerminalReply } from "./terminal-reply.js";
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

async function captureGeminiArgv(
  argv: readonly string[],
  cwd: string,
  signal: AbortSignal,
): Promise<string[]> {
  // Run an owned peer to capture the actual argument boundaries without loading Gemini or making requests.
  const { stdout } = await execa(
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...argv.slice(1)],
    { cwd, env: {}, extendEnv: false, cancelSignal: signal, stdin: "ignore" },
  );
  const args: unknown = JSON.parse(stdout);
  assert(Array.isArray(args) && args.every((value) => typeof value === "string"));
  return args;
}

async function prepareTurn(
  automatic: boolean,
  instructions = caller,
  overrides: Partial<RunCliAgentParams> = {},
) {
  const { dir, sessionTarget } = fixture.session;
  const { model = modelId, preparedModelProfile, ...runOverrides } = overrides;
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
    modelOverride: model,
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
    modelId: model,
    wireModelId: model,
    runtime: "google-gemini-cli",
  });
  params.preparedModelProfile = Object.hasOwn(overrides, "preparedModelProfile")
    ? preparedModelProfile
    : selected;
  expect(selected.modelProfile.resolved.profileId).toBe(
    automatic ? "openclaw/base" : "openclaw/gpt-5",
  );
  const common = buildCommonCommandRunParams(params, {
    disableTools: false,
    bootstrapPromptWarningSignaturesSeen: [],
  });
  expect(common).toHaveProperty("preparedModelProfile", params.preparedModelProfile);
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
    model,
    sessionTarget,
    skillsSnapshot: { prompt: "", skills: [] },
    ...runOverrides,
  });
}

it("marks the chat's saved output active when a Gemini CLI turn starts", async () => {
  const { sessionId } = fixture.session.sessionTarget;
  const owner = { agentId: "main", sessionId };
  onTestFinished(() => removeSpillFiles(owner));
  const file = await writePrivateTempFile("openclaw-tool-result", "saved", { owner });
  const folder = path.dirname(file);
  await fs.utimes(folder, 1, 1);
  const context = await prepareTurn(false, caller, { sessionId });
  await context.preparedBackend.cleanup?.();
  expect((await fs.stat(folder)).mtimeMs).toBeGreaterThan(1_000);
});

it.for(["enabled", "never"])(
  "reports the settled CLI profile after reopening the session (%s)",
  async (mode) => {
    if (mode === "never") {
      carrier = { systemPromptWhen: "never" };
    }
    const { dir, sessionTarget } = fixture.session;
    const context = await prepareTurn(false, caller, { sessionId: sessionTarget.sessionId });
    try {
      const output = { text: "done" };
      const { meta } = buildCliRunResult({
        context,
        output,
        preparedReply: prepareCliRunTerminalReply(context, output),
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: true,
        preparedContextAgentMeta: {},
      });
      const update = expectDefined(
        prepareSessionUsageUpdate({
          modelUsed: meta.agentMeta?.model,
          providerUsed: meta.agentMeta?.provider,
          systemPromptReport: meta.systemPromptReport,
        }),
        "settled usage",
      );
      await patchSessionEntryCore(sessionTarget, (entry) =>
        projectSessionEntryUsageUpdate(entry, update),
      );
    } finally {
      await context.preparedBackend.cleanup?.();
    }
    await cleanupSessionStateForTest({ stateDir: dir });
    clearRuntimeConfigSnapshot();
    const reply = await buildContextReply(
      commandFixture("/context json", {
        ...sessionTarget,
        model: undefined,
        sessionEntry: expectDefined(loadSessionEntry(sessionTarget), "reopened session"),
        cfg: { agents: { defaults: { modelProfile: "fixture/not-installed" } } },
      }),
    );
    const text = expectDefined(reply.text, "context JSON");
    const reported = JSON.parse(text).report.modelProfile;
    if (mode === "never") {
      expect(reported).toBeUndefined();
      return;
    }
    expect(reported).toMatchObject({
      status: "resolved",
      profileId: "openclaw/gpt-5",
      selectionSource: "defaults-explicit",
    });
    expect(text).not.toMatch(/fixture\/not-installed|Caller instructions stay|persona_latch/);
  },
);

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
      captured = await captureGeminiArgv(spawn.argv, context.workspaceDir, signal);
      const result = JSON.stringify({ type: "result", status: "success", result: "ok" }) + "\n";
      spawn.onStdout?.(result);
      return createManagedRun({ ...createSuccessfulProcessExit(), stdout: result });
    });
    try {
      const reuse = context.reusableCliSession;
      expect(reuse.mode).toBe(resumed ? "reuse" : "none");
      expect(context.systemPromptReport).toMatchObject({
        source: "run",
        modelProfile: {
          status: "resolved",
          profileId: automatic ? "openclaw/base" : "openclaw/gpt-5",
          selectionSource: automatic ? "baseline" : "defaults-explicit",
        },
      });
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
      if (value.systemPromptWhen === "never") {
        expect(context.systemPromptReport.modelProfile).toBeUndefined();
      } else {
        expect(context.systemPromptReport.modelProfile).toMatchObject({
          profileId: "openclaw/gpt-5",
        });
      }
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
      expect(context.systemPromptReport.modelProfile).toBeUndefined();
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

function fixtureProfile(
  model: string,
  instructions: { text: string } | { file: { path: string } },
) {
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        {
          apiVersion: "agentprofiles.io/v2",
          kind: "AgentProfile",
          metadata: { namespace: "fixture", name: "gemini" },
          spec: {
            common: {
              behavior: {
                chat: { prompt: { instructions } },
              },
            },
          },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: "fixture/gemini" },
  )({
    providerId: "google",
    canonicalModelId: model,
    wireModelId: model,
    runtime: "google-gemini-cli",
    task: "chat",
  });
}

it("forwards each Gemini profile through process resume and model fallback", async ({ signal }) => {
  const fallback = "gemini-3-flash-preview";
  const marker = (model: string) => `Instructions for ${model} only.`;
  const nativeId = "gemini-native-session";
  const captured: string[][] = [];
  supervisorSpawnMock.mockImplementation(async (spawn) => {
    assert(spawn.mode === "child");
    captured.push(await captureGeminiArgv(spawn.argv, fixture.session.dir, signal));
    // Reject the resumed primary through the same stderr and exit path as a rate-limited CLI.
    if (captured.length === 2) {
      spawn.onStderr?.("429 rate limit exceeded");
      return createManagedRun({ ...createSuccessfulProcessExit(), exitCode: 1 });
    }
    const output = [
      { type: "init", session_id: nativeId },
      { type: "message", role: "assistant", content: "ok" },
      { type: "result", status: "success" },
    ]
      .map((record) => JSON.stringify(record) + "\n")
      .join("");
    spawn.onStdout?.(output);
    return createManagedRun({ ...createSuccessfulProcessExit(), stdout: output });
  });

  async function execute(context: Awaited<ReturnType<typeof prepareTurn>>) {
    try {
      const report = context.systemPromptReport.modelProfile;
      expect(report).toMatchObject({
        status: "resolved",
        profileId: captured.length === 0 ? "openclaw/base" : "[redacted]",
      });
      expect(JSON.stringify(report)).not.toMatch(/fixture\/gemini|Instructions for/);
      const reuse = context.reusableCliSession;
      const output = await executePreparedCliRun(
        context,
        reuse.mode === "reuse" ? reuse.sessionId : undefined,
      );
      expect(output.text).toBe("ok");
      return buildCliSessionBinding(context, expectDefined(output.sessionId, "native id"), output);
    } finally {
      await context.preparedBackend.cleanup?.();
    }
  }

  const binding = await execute(await prepareTurn(true));
  expect(binding.sessionId).toBe(nativeId);
  const result = await runWithModelFallback({
    cfg: undefined,
    provider: "google",
    model: modelId,
    // The Google route normalizes the alias before preparing the next native candidate.
    fallbacksOverride: ["google/gemini-3.1-flash-preview"],
    skipAuthProfileRuntime: true,
    run: async (provider, model) => {
      return execute(
        await prepareTurn(true, caller, {
          model,
          requesterModel: { provider, model },
          cliSessionBinding: binding,
          preparedModelProfile: {
            modelProfile: fixtureProfile(model, { text: marker(model) }),
            selection: { agent: "auto", defaults: "openclaw/gpt-5" },
            policy: undefined,
          },
        }),
      );
    },
  });
  expect(result).toMatchObject({
    outcome: "completed",
    model: fallback,
    attempts: [{ model: modelId, reason: "rate_limit" }],
    result: { sessionId: nativeId },
  });
  expect(captured).toHaveLength(3);
  expect(captured[0]).not.toContain("--resume");
  for (const [index, model] of [modelId, fallback].entries()) {
    const args = expectDefined(captured[index + 1], "resumed process");
    const value = (flag: string) => {
      expect(args.filter((arg) => arg === flag)).toHaveLength(1);
      return expectDefined(args[args.indexOf(flag) + 1], flag);
    };
    expect(value("--resume")).toBe(nativeId);
    expect(value("--model")).toBe(model);
    const prompt = value("--prompt");
    expect(prompt.split(caller)).toHaveLength(2);
    expect(prompt.split(message)).toHaveLength(2);
    expect(prompt.split(marker(model))).toHaveLength(2);
    expect(prompt).not.toContain(marker(index === 0 ? fallback : modelId));
  }
});

it("rejects unsupported profile files through actual preparation", async () => {
  const modelProfile = fixtureProfile(modelId, { file: { path: "instructions.md" } });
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
