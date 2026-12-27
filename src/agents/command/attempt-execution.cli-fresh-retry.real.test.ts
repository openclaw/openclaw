import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { InternalSessionEntry } from "../../config/sessions.js";
import {
  appendTranscriptMessage,
  listSessionEntriesCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  cliRuntimeConfig,
  makeRunAgentAttemptParams,
  makeSessionEntry,
  saveTestAuthProfiles,
} from "./attempt-execution.cli.test-support.js";
import { runAgentAttempt } from "./attempt-execution.js";
import { resolveClaudeCliProjectDirForWorkspace } from "./claude-cli-project-dir.js";

vi.mock("../model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-selection.js")>()),
  isCliProvider: (provider: string, _cfg?: OpenClawConfig) =>
    ["claude-cli", "codex-cli", "google-gemini-cli"].includes(provider.trim().toLowerCase()),
  normalizeProviderId: (provider: string) => provider.trim().toLowerCase(),
}));

vi.mock("../model-runtime-aliases.js", async (importOriginal) => {
  const { createCliRuntimeExecutionProviderMock } =
    await import("./attempt-execution.model-runtime.test-support.js");
  return {
    ...(await importOriginal<typeof import("../model-runtime-aliases.js")>()),
    resolveCliRuntimeExecutionProvider: createCliRuntimeExecutionProviderMock(),
  };
});

describe("CLI fresh-retry real cli-runner recovery (#208264)", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let storePath: string;
  let stubScriptPath: string;
  let invocationsLogPath: string;
  let claudeConfigDir: string;
  let claudeProjectDir: string;
  let previousClaudeConfigDir: string | undefined;

  beforeAll(async () => {
    state = await createOpenClawTestState({ label: "cli-fresh-retry-real" });
    storePath = path.join(state.stateDir, "sessions.json");
    stubScriptPath = path.join(state.stateDir, "fake-claude-cli.mjs");
    invocationsLogPath = path.join(state.stateDir, "cli-invocations.jsonl");
    claudeConfigDir = path.join(state.stateDir, "claude-config");
    previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    claudeProjectDir = resolveClaudeCliProjectDirForWorkspace({ workspaceDir: state.stateDir });
    await fs.mkdir(claudeProjectDir, { recursive: true });

    await fs.writeFile(
      stubScriptPath,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "const args = process.argv.slice(2);",
        'const stdin = fs.readFileSync(0, "utf8");',
        "const logPath = process.env.OPENCLAW_STUB_LOG;",
        "const projectDir = process.env.OPENCLAW_STUB_PROJECT_DIR;",
        'const resumeIdx = args.indexOf("--resume");',
        "const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;",
        'const priorLines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\\n").filter(Boolean).length : 0;',
        'fs.appendFileSync(logPath, JSON.stringify({ call: priorLines, args, resumeId, hasPriorTurn: stdin.includes("initial turn") }) + "\\n");',
        'if (resumeId === "expired-native-session") {',
        "  setTimeout(() => {",
        '    process.stderr.write("session expired\\n");',
        "    process.exit(1);",
        "  }, 100);",
        "} else {",
        '  const resolvedId = resumeId ?? (priorLines === 0 ? "expired-native-session" : "fresh-native-session");',
        '  const replyText = resumeId ? `resumed:${resumeId}` : (priorLines === 0 ? "initial answer" : "recovered after fresh retry");',
        "  fs.writeFileSync(",
        "    path.join(projectDir, `${resolvedId}.jsonl`),",
        '    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: replyText }] } }) + "\\n",',
        '    "utf8",',
        "  );",
        '  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: resolvedId }));',
        '  console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: replyText }] } }));',
        '  console.log(JSON.stringify({ type: "result", subtype: "success", result: replyText, session_id: resolvedId }));',
        "}",
      ].join("\n"),
      "utf8",
    );
  });

  afterAll(async () => {
    if (previousClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    }
    await state.cleanup();
  });

  beforeEach(async () => {
    await fs.rm(invocationsLogPath, { force: true });
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    process.env.OPENCLAW_STUB_LOG = invocationsLogPath;
    process.env.OPENCLAW_STUB_PROJECT_DIR = claudeProjectDir;
    setRuntimeConfigSnapshot(cliRuntimeConfig("claude-cli/opus", "claude-cli"));
    saveTestAuthProfiles(state.agentDir(), {
      "anthropic:test": {
        type: "token",
        provider: "anthropic",
        token: "synthetic-history-account",
      },
    });
    clearSessionStoreCacheForTest();
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [
        {
          id: "claude-cli",
          modelProvider: "anthropic",
          pluginId: "anthropic",
          config: {
            command: process.execPath,
            args: [stubScriptPath],
            resumeArgs: [stubScriptPath, "--resume", "{sessionId}"],
            output: "jsonl",
            jsonlDialect: "claude-stream-json",
            input: "stdin",
            sessionArgs: ["--session-id", "{sessionId}"],
            sessionMode: "always",
            sessionIdFields: ["session_id", "sessionId"],
            reseedFromRawTranscriptWhenUncompacted: true,
            freshSessionRecovery: "invalidated-only",
            serialize: false,
          },
        },
      ],
    });
  });

  afterEach(() => {
    delete process.env.OPENCLAW_STUB_LOG;
    delete process.env.OPENCLAW_STUB_PROJECT_DIR;
    clearRuntimeConfigSnapshot();
    cliBackendsTesting.resetDepsForTest();
    clearSessionStoreCacheForTest();
  });

  it("clears stale cached writer binding through real runCliAgent, retries fresh with history, and resumes on next turn", async () => {
    const sessionKey = "agent:main:direct:cli-fresh-retry-real";
    const sessionId = "session-real-fresh-retry";
    const sessionFile = path.join(state.stateDir, "real-retry-transcript.jsonl");
    const cfg = cliRuntimeConfig("claude-cli/opus", "claude-cli");
    setRuntimeConfigSnapshot(cfg);

    const readStore = () =>
      Object.fromEntries(
        listSessionEntriesCore({ storePath }).map((row) => [row.sessionKey, row.entry]),
      );

    // Turn 0: establish a genuine CLI session binding in SQLite.
    const initialEntry: InternalSessionEntry = {
      ...makeSessionEntry(sessionId, { sessionFile }),
      lifecycleRevision: "rev-1",
      activeWriterRunId: "prior-run",
    };
    await replaceSessionEntry({ sessionKey, storePath }, initialEntry);
    const turn0Admission = prepareSystemAgentRunAdmission(
      cfg,
      "prior-run",
      "main",
      "cli-fresh-retry-real",
    );
    try {
      const turn0 = await runAgentAttempt(
        makeRunAgentAttemptParams({
          cfg,
          providerOverride: "claude-cli",
          modelOverride: "opus",
          configuredAuthProfileId: "anthropic:test",
          authProfileProvider: "anthropic",
          sessionKey,
          sessionId,
          sessionTarget: { agentId: "main", sessionId, sessionKey, storePath },
          sessionFile,
          runId: "prior-run",
          preparedRunAdmission: turn0Admission,
          sessionEntry: initialEntry,
          sessionStore: { [sessionKey]: initialEntry },
          storePath,
          workspaceDir: state.stateDir,
          agentDir: state.agentDir(),
          body: "initial turn",
          sessionHasHistory: false,
          timeoutMs: 10_000,
        }),
      );
      expect(turn0.payloads).toEqual([{ text: "initial answer" }]);
    } finally {
      turn0Admission.close();
    }

    const boundEntry = readStore()[sessionKey] as InternalSessionEntry;
    expect(boundEntry.cliSessionBindings?.["claude-cli"]?.sessionId).toBe("expired-native-session");

    await appendTranscriptMessage(
      { agentId: "main", sessionId, sessionKey, storePath },
      {
        eventId: "turn0-user",
        now: 1_000,
        message: { role: "user", content: "initial turn", timestamp: 1_000 },
      },
    );
    await appendTranscriptMessage(
      { agentId: "main", sessionId, sessionKey, storePath },
      {
        eventId: "turn0-assistant",
        now: 2_000,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "initial answer" }],
          api: "cli",
          provider: "claude-cli",
          model: "opus",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 2_000,
        },
      },
    );

    // Turn 1: cached entry carries activeWriterRunId="prior-run", while SQLite advances to "current-admitted-run".
    const staleCachedEntry: InternalSessionEntry = {
      ...boundEntry,
      activeWriterRunId: "prior-run",
    };
    const liveStoreEntry: InternalSessionEntry = {
      ...boundEntry,
      activeWriterRunId: "current-admitted-run",
    };
    const turn1Admission = prepareSystemAgentRunAdmission(
      cfg,
      "current-admitted-run",
      "main",
      "cli-fresh-retry-real",
    );
    let writerAdvanced = false;
    try {
      const turn1 = await runAgentAttempt(
        makeRunAgentAttemptParams({
          cfg,
          providerOverride: "claude-cli",
          modelOverride: "opus",
          configuredAuthProfileId: "anthropic:test",
          authProfileProvider: "anthropic",
          sessionKey,
          sessionId,
          sessionTarget: { agentId: "main", sessionId, sessionKey, storePath },
          sessionFile,
          runId: "current-admitted-run",
          preparedRunAdmission: turn1Admission,
          sessionEntry: staleCachedEntry,
          sessionStore: { [sessionKey]: staleCachedEntry },
          storePath,
          workspaceDir: state.stateDir,
          agentDir: state.agentDir(),
          body: "retry this turn",
          sessionHasHistory: true,
          timeoutMs: 10_000,
          opts: {
            onExecutionStarted: async () => {
              if (!writerAdvanced) {
                writerAdvanced = true;
                await replaceSessionEntry({ sessionKey, storePath }, liveStoreEntry);
              }
            },
          },
        }),
      );
      expect(turn1.payloads).toEqual([{ text: "recovered after fresh retry" }]);
    } finally {
      turn1Admission.close();
    }

    const afterTurn1 = readStore()[sessionKey] as InternalSessionEntry;
    expect(afterTurn1.cliSessionBindings?.["claude-cli"]?.sessionId).toBe("fresh-native-session");

    // Turn 2: subsequent turn resumes the newly persisted fresh-native-session.
    const turn2Entry: InternalSessionEntry = {
      ...afterTurn1,
      activeWriterRunId: "next-turn-run",
    };
    await replaceSessionEntry({ sessionKey, storePath }, turn2Entry);
    const turn2Admission = prepareSystemAgentRunAdmission(
      cfg,
      "next-turn-run",
      "main",
      "cli-fresh-retry-real",
    );
    try {
      const turn2 = await runAgentAttempt(
        makeRunAgentAttemptParams({
          cfg,
          providerOverride: "claude-cli",
          modelOverride: "opus",
          configuredAuthProfileId: "anthropic:test",
          authProfileProvider: "anthropic",
          sessionKey,
          sessionId,
          sessionTarget: { agentId: "main", sessionId, sessionKey, storePath },
          sessionFile,
          runId: "next-turn-run",
          preparedRunAdmission: turn2Admission,
          sessionEntry: turn2Entry,
          sessionStore: { [sessionKey]: turn2Entry },
          storePath,
          workspaceDir: state.stateDir,
          agentDir: state.agentDir(),
          body: "follow up turn",
          sessionHasHistory: true,
          timeoutMs: 10_000,
        }),
      );
      expect(turn2.payloads).toEqual([{ text: "resumed:fresh-native-session" }]);
    } finally {
      turn2Admission.close();
    }

    const invocations = (await fs.readFile(invocationsLogPath, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { call: number; resumeId: string | null; hasPriorTurn: boolean },
      );
    expect(invocations).toHaveLength(4);
    expect(invocations[0]).toMatchObject({ call: 0, resumeId: null });
    expect(invocations[1]).toMatchObject({ call: 1, resumeId: "expired-native-session" });
    expect(invocations[2]).toMatchObject({ call: 2, resumeId: null, hasPriorTurn: true });
    expect(invocations[3]).toMatchObject({ call: 3, resumeId: "fresh-native-session" });
  });
});
