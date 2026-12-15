import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mockClaudeManagedSettings } from "../../../test/helpers/claude-managed-settings.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  CliBackendExecute,
  CliBackendLiveSessionHandle,
} from "../../plugins/cli-backend.types.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as executableIdentity from "../cli-executable-identity.js";
import { parseCliOutput } from "../cli-output.js";
import { createClaudeBackend, joinJsonlFrames } from "../cli-output.test-helpers.js";
import type { IsolatedCompletionResult } from "../isolated-completion.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { runUtilityCompletion } from "../utility-completion.js";
import { closeCliLiveSession } from "./cli-live-session-registry.js";
import * as nodeClaude from "./execute-node-claude.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";
import type { PreparedCliRunContext } from "./types.js";

// The ordinary-Linux cases must not depend on whether the test host itself is WSL.
const hostWsl = vi.hoisted(() => ({ value: false }));
vi.mock("../../infra/wsl.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/wsl.js")>()),
  isWSLEnv: () => hostWsl.value,
  isWSL2Sync: () => hostWsl.value,
}));

// Frames Claude Code 2.1.346 prints when its own login has hit the weekly limit
// (identifiers replaced; the reset is 17 Dec 2026 17:00 UTC).
const RESET_SECONDS = 1_797_526_800;
const notice = "You've hit your weekly limit · resets Dec 17, 5pm (UTC)";
const rateLimitEvent = (status: string, rateLimitType = "seven_day") => ({
  type: "rate_limit_event",
  rate_limit_info: {
    status,
    resetsAt: RESET_SECONDS,
    rateLimitType,
    overageStatus: "rejected",
    isUsingOverage: false,
  },
  session_id: "session-weekly-limit",
});
const limitedAssistant = {
  type: "assistant",
  message: {
    id: "msg-weekly-limit",
    model: "<synthetic>",
    role: "assistant",
    type: "message",
    content: [{ type: "text", text: notice }],
  },
  session_id: "session-weekly-limit",
  error: "rate_limit",
  is_api_error_message: true,
  api_error_status: 429,
  api_error: "usage_limit_reached",
};
const limitedResult = (fields: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  num_turns: 1,
  session_id: "session-weekly-limit",
  terminal_reason: "api_error",
  api_error_status: 429,
  api_error_type: "rate_limit_error",
  api_error: "usage_limit_reached",
  result: notice,
  ...fields,
});

function parseClaude(...frames: unknown[]) {
  return parseCliOutput({
    raw: joinJsonlFrames(...frames),
    backend: createClaudeBackend("claude"),
    providerId: "claude-cli",
    outputMode: "jsonl",
  });
}

describe("Claude CLI usage-limit reset parsing", () => {
  it("keeps the reset from a rejected shared-window event on a usage-limit result", () => {
    const output = parseClaude(rateLimitEvent("rejected"), limitedAssistant, limitedResult());
    expect(output?.errorText).toBe(notice);
    expect(output?.usageLimitResetAt).toBe(RESET_SECONDS * 1000);
    expect(
      parseClaude(rateLimitEvent("rejected", "five_hour"), limitedResult())?.usageLimitResetAt,
    ).toBe(RESET_SECONDS * 1000);
  });

  it("ignores an allowed event", () => {
    const output = parseClaude(rateLimitEvent("allowed"), limitedAssistant, limitedResult());
    expect(output?.errorText).toBe(notice);
    expect(output?.usageLimitResetAt).toBeUndefined();
  });

  it("ignores a per-model window, which must not hold the other models", () => {
    const output = parseClaude(rateLimitEvent("rejected", "seven_day_opus"), limitedResult());
    expect(output?.usageLimitResetAt).toBeUndefined();
  });

  it("ignores a generic 429 even after a rejected event", () => {
    const output = parseClaude(
      rateLimitEvent("rejected"),
      limitedResult({
        api_error: "rate_limit_error",
        result: "API Error: 429 rate limit exceeded",
      }),
    );
    expect(output?.errorText).toBe("API Error: 429 rate limit exceeded");
    expect(output?.usageLimitResetAt).toBeUndefined();
  });
});

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);
const now = Date.UTC(2026, 11, 15, 4, 0);
const refusal = joinJsonlFrames(rateLimitEvent("rejected"), limitedAssistant, limitedResult());
const answeredResult = {
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: "session-healthy",
  result: "done",
};
const answer = joinJsonlFrames({
  ...answeredResult,
  usage: { input_tokens: 3, output_tokens: 1 },
});

type RunOptions = {
  home: string;
  final?: boolean;
  env?: Record<string, string>;
  authProfileId?: string;
  node?: boolean;
  stdout?: string;
  exitCode?: number;
  args?: string[];
  command?: string;
};

// A stand-in for the native Claude Code executable, which OpenClaw verifies by its name and the
// absence of a script header before trusting the login it uses.
const fixtureBin = mkdtempSync(path.join(os.tmpdir(), "openclaw-claude-bin-"));
const nativeClaude = path.join(fixtureBin, "claude");
writeFileSync(nativeClaude, "\u007fELF native fixture", { mode: 0o755 });
const claudeWrapper = path.join(fixtureBin, "wrapper", "claude");
mkdirSync(path.dirname(claudeWrapper));
writeFileSync(claudeWrapper, '#!/bin/sh\nCLAUDE_CONFIG_DIR="$HOME/.claude-$1" exec claude "$@"\n', {
  mode: 0o755,
});
afterAll(() => rmSync(fixtureBin, { recursive: true, force: true }));
const claudeRuntime = {
  kind: "bundled-package-tree",
  packageName: "@anthropic-ai/claude-code",
  entrypoint: "command",
  nativeExecutableNames: ["claude", "claude.exe"],
} as const;

function claudeContext({
  home,
  env,
  authProfileId,
  node,
  args = [],
  command = nativeClaude,
  ...options
}: RunOptions) {
  const isFinalFallbackAttempt = "final" in options ? options.final : false;
  return createPreparedCliContext(
    {
      provider: "claude-cli",
      model: "opus",
      runId: "run-usage-limit",
      agentId: "main",
      isFinalFallbackAttempt,
    },
    {
      id: "claude-cli",
      bundleMcp: false,
      runtimeArtifact: claudeRuntime,
      config: { command, args, output: "jsonl", input: "stdin", serialize: true },
    },
    {
      effectiveAuthProfileId: authProfileId,
      ...(node
        ? { executionTarget: { kind: "node", placement: { nodeId: "node-a" } } as const }
        : {}),
      preparedBackend: {
        backend: {
          command,
          args,
          output: "jsonl",
          input: "stdin",
          serialize: true,
        },
        env: { CLAUDE_CONFIG_DIR: home, ...env },
      } satisfies PreparedCliRunContext["preparedBackend"],
    },
  );
}

/** Runs one Claude turn; onStart fires when Claude Code itself is started. */
function launchClaude(
  { stdout = answer, exitCode = 0, ...options }: RunOptions,
  onStart: () => void,
) {
  const exit = { ...createSuccessfulProcessExit(), exitCode };
  supervisorSpawnMock.mockReset().mockImplementation(async (input) => {
    onStart();
    input.onStdout?.(stdout);
    return createManagedRun(exit);
  });
  vi.spyOn(nodeClaude, "executeNodeClaudeRun").mockImplementation(async ({ consumeStdout }) => {
    onStart();
    consumeStdout(stdout);
    return {
      result: { ...exit, oomScoreWrapperSelected: false },
      nodeRunAbortSignal: new AbortController().signal,
      nodeRunTruncated: false,
    };
  });
  return executePreparedCliRun(claudeContext(options));
}

/** Runs one Claude turn and reports whether Claude Code was started and how the turn ended. */
async function runClaude(options: RunOptions) {
  let started = false;
  const outcome = await launchClaude(options, () => {
    started = true;
  }).then(
    (output) => output.text,
    (error: unknown) => (error as { reason?: string }).reason,
  );
  return { started, outcome };
}

const refuse = (options: RunOptions) => runClaude({ ...options, stdout: refusal, exitCode: 1 });
const answered = { started: true, outcome: "done" };
const skipped = { started: false, outcome: "rate_limit" };

describe("Claude CLI usage limit on its own sign-in", () => {
  const homes: string[] = [];
  const claudeHome = (credentials: string | undefined = '{"signIn":"a"}') => {
    const home = mkdtempSync(path.join(os.tmpdir(), "openclaw-claude-home-"));
    homes.push(home);
    if (credentials) {
      writeFileSync(path.join(home, ".credentials.json"), credentials);
    }
    return home;
  };
  const signIn = (home: string, credentials: string) => {
    rmSync(path.join(home, ".credentials.json"));
    writeFileSync(path.join(home, ".credentials.json"), credentials);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    hostWsl.value = false;
    // Keep the host's own Claude login, credentials and administrator policy out of these runs.
    for (const key of Object.keys(process.env)) {
      if (/^(ANTHROPIC_|CLAUDE_)/u.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
    const managed = mkdtempSync(path.join(os.tmpdir(), "openclaw-claude-managed-"));
    homes.push(managed);
    mockClaudeManagedSettings(managed);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([0, 1])("skips the sign-in until its reset after a refusal (exit %i)", async (code) => {
    const home = claudeHome();
    expect(await runClaude({ home, stdout: refusal, exitCode: code })).toEqual({
      started: true,
      outcome: "rate_limit",
    });
    expect(await runClaude({ home })).toEqual(skipped);
    vi.setSystemTime(RESET_SECONDS * 1000 - 1);
    expect(await runClaude({ home })).toEqual(skipped);
    vi.setSystemTime(RESET_SECONDS * 1000);
    expect(await runClaude({ home })).toEqual(answered);
  });

  it.each([true, undefined])(
    "still starts Claude when no fallback remains (final=%s), and a success lifts the limit",
    async (final) => {
      const home = claudeHome();
      await refuse({ home });
      expect(await runClaude({ home, final })).toEqual(answered);
      expect(await runClaude({ home })).toEqual(answered);
    },
  );

  it("starts Claude for a replacement sign-in in the same home", async () => {
    const home = claudeHome();
    await refuse({ home });
    signIn(home, '{"signIn":"b"}');
    expect(await runClaude({ home })).toEqual(answered);
  });

  it("keeps the limit when a different Claude home succeeds", async () => {
    const limited = claudeHome();
    const healthy = claudeHome();
    await refuse({ home: limited });
    expect(await runClaude({ home: healthy })).toEqual(answered);
    expect(await runClaude({ home: limited })).toEqual(skipped);
  });

  it.each<[string, Partial<RunOptions>]>([
    ["a forwarded auth profile", { authProfileId: "anthropic:work" }],
    ["a credential in the environment", { env: { ANTHROPIC_API_KEY: "test-key" } }],
    ["a paired node", { node: true }],
  ])("neither limits nor is limited by %s", async (_label, other) => {
    const home = claudeHome();
    await refuse({ home, ...other });
    expect(await runClaude({ home })).toEqual(answered);

    await refuse({ home });
    expect(await runClaude({ home, ...other })).toEqual(answered);
    expect(await runClaude({ home })).toEqual(skipped);
  });

  it.each<[string, string[]]>([
    ["a settings file", ["--settings", "/etc/claude/team.json"]],
    ["inline settings with an API key helper", ['--settings={"apiKeyHelper":"vault read"}']],
    [
      "inline settings that set a credential",
      ["--managed-settings", '{"env":{"ANTHROPIC_API_KEY":"k"}}'],
    ],
  ])("neither limits nor is limited by a launch with %s", async (_label, args) => {
    const home = claudeHome();
    await refuse({ home, args });
    expect(await runClaude({ home })).toEqual(answered);

    await refuse({ home });
    expect(await runClaude({ home, args })).toEqual(answered);
    expect(await runClaude({ home })).toEqual(skipped);
  });

  it("neither limits nor is limited by a launch through a wrapper that may pick another login", async () => {
    const home = claudeHome();
    await refuse({ home, command: claudeWrapper });
    expect(await runClaude({ home })).toEqual(answered);

    await refuse({ home });
    expect(await runClaude({ home, command: claudeWrapper })).toEqual(answered);
    expect(await runClaude({ home })).toEqual(skipped);
  });

  it("keeps the limit for OpenClaw's own inline settings", async () => {
    const home = claudeHome();
    const args = ["--settings", '{"disableAllHooks":true,"enabledPlugins":{}}'];
    await refuse({ home });
    expect(await runClaude({ home, args })).toEqual(skipped);
  });

  it("starts Claude normally when the sign-in cannot be probed", async () => {
    const home = claudeHome("");
    symlinkSync(".credentials.json", path.join(home, ".credentials.json"));
    expect(await refuse({ home })).toEqual({ started: true, outcome: "rate_limit" });
    expect(await runClaude({ home })).toEqual(answered);
  });

  it.each<[string, NodeJS.Platform, string | undefined]>([
    ["macOS, where the Keychain may hold the sign-in", "darwin", undefined],
    ["a home without a credentials file", "linux", ""],
  ])("always starts Claude on %s", async (_label, platform, credentials) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const home = claudeHome(credentials);
    await refuse({ home });
    expect(await runClaude({ home })).toEqual(answered);
  });

  it("always starts Claude on WSL, where Windows policy may select the sign-in", async () => {
    hostWsl.value = true;
    const home = claudeHome();
    await refuse({ home });
    expect(await runClaude({ home })).toEqual(answered);
  });

  it("ignores a reset that is past or beyond a weekly window", async () => {
    const home = claudeHome();
    vi.setSystemTime(RESET_SECONDS * 1000 - 9 * 24 * 3_600_000);
    await refuse({ home });
    expect(await runClaude({ home })).toEqual(answered);
    vi.setSystemTime(RESET_SECONDS * 1000 + 1);
    await refuse({ home });
    expect(await runClaude({ home })).toEqual(answered);
  });

  it("lets utility completions fall back without starting Claude, except with a saved profile", async () => {
    const home = claudeHome();
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: "anthropic/claude-opus-5-5",
          utilityModel: {
            primary: "anthropic/claude-haiku-5-5",
            fallbacks: ["anthropic/claude-opus-5-5", "google/gemini-4-neon"],
          },
          models: { "anthropic/*": { agentRuntime: { id: "claude-cli" } } },
        },
      },
    };
    const utility = async (authProfileId?: string) => {
      const tried: string[] = [];
      await runUtilityCompletion(
        {
          config,
          agentId: "main",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          agentHarnessRuntimeOverride: "claude-cli",
          useUtilityModel: true,
          systemPrompt: "Title this chat.",
          prompt: "hi",
          timeoutMs: 1_000,
          authProfileId,
        },
        async (candidate) => {
          if (candidate.provider === "anthropic") {
            const { started, outcome } = await runClaude({
              home,
              final: candidate.isFinalFallbackAttempt,
              authProfileId: candidate.authProfileId,
            });
            if (started) {
              tried.push(candidate.model);
            }
            if (outcome !== "done") {
              throw Object.assign(new Error("usage limit"), { status: 429 });
            }
          } else {
            tried.push(candidate.model);
          }
          return { text: "done" } as IsolatedCompletionResult;
        },
      );
      return tried;
    };

    await refuse({ home });
    expect(await utility()).toEqual(["gemini-4-neon"]);
    expect(await utility("anthropic:work")).toEqual(["claude-haiku-5-5"]);
  });

  it("checks the Claude runtime only when a limit is read, recorded or cleared", async () => {
    const verify = vi.spyOn(executableIdentity, "resolveCliExecutableIdentity");
    const home = claudeHome();
    expect(await runClaude({ home })).toEqual(answered);
    expect(verify).not.toHaveBeenCalled();
    await refuse({ home });
    expect(verify).toHaveBeenCalledOnce();
  });

  it("starts Claude once more, as the last attempt, when the only backup is skipped", async () => {
    await withOpenClawTestState({ label: "claude-held-backup" }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: { backup: { type: "api_key", provider: "google", key: "fixture-key" } },
        usageStats: {
          backup: { disabledUntil: Date.now() + 3_600_000, disabledReason: "billing" },
        },
      });
      const home = claudeHome();
      await refuse({ home });
      const fallback = (models: string[], stdout?: string, backup?: () => string) => {
        const tried: string[] = [];
        return runWithModelFallback({
          cfg: {
            agents: {
              defaults: {
                model: { primary: `anthropic/${models[0]}` },
                models: { "anthropic/*": { agentRuntime: { id: "claude-cli" } } },
              },
            },
          },
          agentDir: state.agentDir(),
          provider: "anthropic",
          model: models[0]!,
          fallbacksOverride: [
            ...models.slice(1).map((m) => `anthropic/${m}`),
            "google/gemini-4-neon",
          ],
          run: async (provider, model, options) => {
            if (provider !== "anthropic") {
              tried.push(`${model} final=${options?.isFinalFallbackAttempt}`);
              return backup?.() ?? "backup";
            }
            await launchClaude(
              {
                home,
                final: options?.isFinalFallbackAttempt,
                ...(stdout ? { stdout, exitCode: 1 } : {}),
              },
              () => tried.push(model),
            );
            return model;
          },
        }).then(
          (r) => ({ tried, result: r.result }),
          () => ({ tried, result: "failed" }),
        );
      };

      // The backup runs as the last attempt it really is; Claude is retried only if it fails.
      await state.writeAuthProfiles({
        version: 1,
        profiles: { backup: { type: "api_key", provider: "google", key: "fixture-key" } },
      });
      expect(await fallback(["claude-opus-5-5"], undefined, () => "backup")).toEqual({
        tried: ["gemini-4-neon final=true"],
        result: "backup",
      });
      expect(
        await fallback(["claude-opus-5-5"], undefined, () => {
          throw Object.assign(new Error("backup overloaded"), { status: 529 });
        }),
      ).toEqual({
        tried: ["gemini-4-neon final=true", "claude-opus-5-5"],
        result: "claude-opus-5-5",
      });
      await state.writeAuthProfiles({
        version: 1,
        profiles: { backup: { type: "api_key", provider: "google", key: "fixture-key" } },
        usageStats: {
          backup: { disabledUntil: Date.now() + 3_600_000, disabledReason: "billing" },
        },
      });
      await refuse({ home });
      expect(await fallback(["claude-opus-5-5"])).toEqual({
        tried: ["claude-opus-5-5"],
        result: "claude-opus-5-5",
      });
      await refuse({ home });
      expect(await fallback(["claude-opus-5-5", "claude-haiku-5-5"], refusal)).toEqual({
        tried: ["claude-opus-5-5", "claude-haiku-5-5"],
        result: "failed",
      });
    });
  });

  it("holds back a certain new live Claude process, but never a session with a warm process", async () => {
    const home = claudeHome();
    const phases: string[] = [];
    const live = (session: string, model: string, stdout = answer) => {
      let started = false;
      const execute: CliBackendExecute = async function* (execution) {
        // Mirrors the Claude runtime: reuse a matching warm process, otherwise replace it.
        const capability = execution.liveSession!;
        const existing = capability.current();
        if (existing?.fingerprint === capability.fingerprint) {
          capability.activate(existing);
        } else {
          await capability.restart();
          started = true;
          const handle: CliBackendLiveSessionHandle = {
            generation: `${session}-${model}`,
            fingerprint: capability.fingerprint,
            isIdle: () => true,
            close: () => capability.remove(handle),
            waitForExit: async () => {},
          };
          capability.register(handle);
          capability.activate(handle);
        }
        for (const line of stdout.trim().split("\n")) {
          yield JSON.parse(line) as Record<string, unknown>;
        }
      };
      const context = claudeContext({ home });
      Object.assign(context.params, { sessionId: session, sessionKey: `agent:main:${session}` });
      Object.assign(context, { modelId: model, normalizedModel: model });
      context.executionTarget = { kind: "plugin", execute };
      context.preparedBackend.backend.liveSession = "claude-stdio";
      context.params.onExecutionPhase = ({ phase }) => phases.push(`${session}:${phase}`);
      return executePreparedCliRun(context).then(
        (output) => ({ started, outcome: output.text }),
        (error: unknown) => ({ started, outcome: (error as { reason?: string }).reason }),
      );
    };
    onTestFinished(async () => {
      for (const session of ["warm", "limited", "fresh"]) {
        await closeCliLiveSession(
          {
            params: { agentId: "main", sessionId: session, sessionKey: `agent:main:${session}` },
            backendResolved: { id: "claude-cli" },
          } as PreparedCliRunContext,
          "restart",
        ).catch(() => {});
      }
    });

    expect(await live("warm", "opus")).toEqual(answered);
    expect(await live("limited", "opus", refusal)).toEqual({
      started: true,
      outcome: "rate_limit",
    });
    // The warm process keeps its own sign-in: reused, not held back, and it clears nothing.
    expect(await live("warm", "opus")).toEqual({ started: false, outcome: "done" });
    expect(await live("fresh", "opus")).toEqual(skipped);
    // A new process is certain there, so it is held before any launch work is reported.
    expect(phases.filter((phase) => phase.startsWith("fresh:"))).toEqual([]);
    // With a warm process the runtime decides on reuse only after the launch is reported, so a
    // replacement after a model change starts Claude Code as before and the limit stays.
    expect(await live("warm", "haiku", refusal)).toEqual({ started: true, outcome: "rate_limit" });
    expect(await live("fresh", "opus")).toEqual(skipped);
  });

  it("keeps the limit after a final turn that reported no model output", async () => {
    const home = claudeHome();
    await refuse({ home });
    expect(await runClaude({ home, final: true, stdout: joinJsonlFrames(answeredResult) })).toEqual(
      answered,
    );
    expect(await runClaude({ home })).toEqual(skipped);
  });

  it("keeps the limit after a manual compaction that had nothing to compact", async () => {
    const home = claudeHome();
    await refuse({ home });
    const skippedCompaction = JSON.stringify({ type: "compaction_skipped" });
    const context = claudeContext({ home, final: undefined });
    context.params.controlOperation = "compact";
    context.reusableCliSession = { mode: "reuse", sessionId: "native-session" };
    const skip = { ok: true, compacted: false, reason: "Not enough messages to compact." } as const;
    const missing = { ok: false as const, reason: "Missing compaction acknowledgement" };
    context.backendResolved.manualCompaction = {
      input: "arg",
      buildPrompt: () => "/compact",
      validateOutput: (output) => (output.includes(skippedCompaction) ? skip : missing),
      createJsonlValidator() {
        let sawSkip = false;
        return {
          observeLine(line) {
            sawSkip ||= line === skippedCompaction;
          },
          finish: () => (sawSkip ? skip : missing),
        };
      },
    };
    supervisorSpawnMock.mockReset().mockImplementationOnce(async (input) => {
      input.onStdout?.(`${skippedCompaction}\n`);
      return createManagedRun(createSuccessfulProcessExit());
    });
    await expect(executePreparedCliRun(context)).resolves.toMatchObject({
      nativeCompaction: { compactionCount: 0 },
    });
    expect(await runClaude({ home })).toEqual(skipped);
  });
});
