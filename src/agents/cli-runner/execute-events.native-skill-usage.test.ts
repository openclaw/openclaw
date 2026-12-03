// Claude CLI loads OpenClaw skills through its own Skill tool, outside the OpenClaw
// tool wrapper. The run receipt and skill.used event must still name the canonical SKILL.md.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticSkillUsedEvent,
} from "../../infra/diagnostic-events.js";
import { consumeRunSkillUsage } from "../../skills/runtime/run-usage.js";
import { createCanonicalFixtureSkill } from "../../skills/test-support/test-helpers.js";
import { recordAdjustedParamsForToolCall } from "../agent-tools.before-tool-call.js";
import { createCliJsonlStreamingParser } from "../cli-output-stream.js";
import { canonicalizePath } from "../utils/paths.js";
import { prepareClaudeCliSkillsPlugin } from "./claude-skills-plugin.js";
import { createCliEventHandlers } from "./execute-events.js";
import { buildContext, buildToolTracking } from "./execute-events.tool-result-args.test-support.js";

// Record shapes captured from Claude Code 2.1.310 stream-json output.
function skillToolUse(id: string, skill: string) {
  return `${JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name: "Skill", input: { skill } }],
    },
  })}\n`;
}

function skillToolResult(id: string, skill: string, isError = false) {
  return `${JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: isError ? `Unknown skill: ${skill}` : `Launching skill: ${skill}`,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
    tool_use_result: isError ? undefined : { success: true, commandName: skill },
  })}\n`;
}

function readToolUse(id: string, filePath: string) {
  return `${JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name: "Read", input: { file_path: filePath } }],
    },
  })}\n`;
}

function readToolResult(id: string, isError = false) {
  return `${JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: isError ? "File not found" : "1: Steps.",
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
    tool_use_result: isError
      ? undefined
      : { type: "text", file: { filePath: "read", numLines: 1 } },
  })}\n`;
}

async function prepareRun(runId: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-native-skill-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const skillDir = path.join(root, "workspace", "skills", "deploy-notes");
  await fs.mkdir(skillDir, { recursive: true });
  const skillFile = path.join(skillDir, "SKILL.md");
  await fs.writeFile(skillFile, "---\nname: deploy-notes\ndescription: Deploys.\n---\nSteps.\n");
  const skill = createCanonicalFixtureSkill({
    name: "deploy-notes",
    description: "Deploys.",
    filePath: skillFile,
    baseDir: skillDir,
    source: "openclaw-workspace",
  });
  const plugin = await prepareClaudeCliSkillsPlugin({
    backendId: "claude-cli",
    skillsSnapshot: { prompt: "", skills: [{ name: skill.name }], resolvedSkills: [skill] },
  });
  onTestFinished(plugin.cleanup);
  const context = buildContext(runId);
  context.claudeSkillsPlugin = plugin;
  const handlers = createCliEventHandlers({
    context,
    toolTracking: buildToolTracking(),
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const parser = createCliJsonlStreamingParser({
    providerId: "claude-cli",
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    onAssistantDelta: vi.fn(),
    onToolUseStart: handlers.emitParsedToolUseStart,
    onToolResult: handlers.emitParsedToolResult,
  });
  const events: DiagnosticSkillUsedEvent[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event) => {
      if (event.type === "skill.used") {
        events.push(event);
      }
    }),
  );
  return { parser, events, skillFile: canonicalizePath(skillFile) };
}

describe("Claude CLI native Skill tool usage", () => {
  it("records a successful native Skill load against the canonical SKILL.md", async () => {
    const runId = "native-skill-usage";
    const { parser, events, skillFile } = await prepareRun(runId);

    parser.push(skillToolUse("toolu_1", "openclaw-skills:deploy-notes"));
    parser.push(skillToolResult("toolu_1", "openclaw-skills:deploy-notes"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([
      { name: "deploy-notes", source: "workspace", activation: "read", skillFile },
    ]);
    expect(events).toMatchObject([
      {
        type: "skill.used",
        runId,
        agentId: "main",
        skillName: "deploy-notes",
        skillSource: "workspace",
        activation: "read",
        toolName: "Skill",
        toolCallId: "toolu_1",
      },
    ]);
  });

  it("ignores failed loads and Claude skills OpenClaw did not materialize", async () => {
    const runId = "native-skill-usage-ignored";
    const { parser, events } = await prepareRun(runId);

    parser.push(skillToolUse("toolu_err", "openclaw-skills:deploy-notes"));
    parser.push(skillToolResult("toolu_err", "openclaw-skills:deploy-notes", true));
    parser.push(skillToolUse("toolu_user", "user-skill"));
    parser.push(skillToolResult("toolu_user", "user-skill"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([]);
    expect(events).toEqual([]);
  });
});

async function prepareNativeReadRun(
  runId: string,
  options?: {
    paramsSnapshot?: boolean;
    preparedSnapshot?: boolean;
    sandboxSkillFile?: boolean;
  },
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-native-read-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const skillDir = path.join(root, "workspace", "skills", "deploy-notes");
  await fs.mkdir(skillDir, { recursive: true });
  const skillFile = path.join(skillDir, "SKILL.md");
  await fs.writeFile(skillFile, "---\nname: deploy-notes\ndescription: Deploys.\n---\nSteps.\n");
  const unrelatedFile = path.join(root, "workspace", "NOTES.md");
  await fs.writeFile(unrelatedFile, "Notes.\n");
  const skill = createCanonicalFixtureSkill({
    name: "deploy-notes",
    description: "Deploys.",
    filePath: skillFile,
    baseDir: skillDir,
    source: "openclaw-workspace",
  });
  const canonicalSkillFile = canonicalizePath(skillFile);
  const skillsSnapshot = {
    prompt: "",
    skills: [{ name: skill.name }],
    resolvedSkills: [skill],
  };
  const context = buildContext(runId);
  if (options?.paramsSnapshot ?? true) {
    context.params.skillsSnapshot = skillsSnapshot;
  }
  let sandboxSkillFile: string | undefined;
  if (options?.sandboxSkillFile) {
    const sandboxSkillDir = path.join(root, "sandbox", "skills", "deploy-notes");
    await fs.mkdir(sandboxSkillDir, { recursive: true });
    sandboxSkillFile = path.join(sandboxSkillDir, "SKILL.md");
    await fs.writeFile(
      sandboxSkillFile,
      "---\nname: deploy-notes\ndescription: Deploys.\n---\nSteps.\n",
    );
    context.mcpSkillReadContext = {
      skillUsagePaths: [
        {
          readPath: sandboxSkillFile,
          skillFile: canonicalSkillFile,
          skillName: skill.name,
          skillSource: "workspace",
        },
      ],
    };
  } else if (options?.preparedSnapshot) {
    context.mcpSkillReadContext = { skillsSnapshot };
  }
  const handlers = createCliEventHandlers({
    context,
    toolTracking: buildToolTracking(),
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const parser = createCliJsonlStreamingParser({
    providerId: "claude-cli",
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    onAssistantDelta: vi.fn(),
    onToolUseStart: handlers.emitParsedToolUseStart,
    onToolResult: handlers.emitParsedToolResult,
  });
  const events: DiagnosticSkillUsedEvent[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event) => {
      if (event.type === "skill.used") {
        events.push(event);
      }
    }),
  );
  return { parser, events, skillFile: canonicalSkillFile, sandboxSkillFile, unrelatedFile };
}

describe("Claude CLI native Read tool usage", () => {
  it("records a successful native Read of a known SKILL.md", async () => {
    const runId = "native-read-skill-usage";
    const { parser, events, skillFile } = await prepareNativeReadRun(runId);

    parser.push(readToolUse("toolu_read", skillFile));
    parser.push(readToolResult("toolu_read"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([
      { name: "deploy-notes", source: "workspace", activation: "read", skillFile },
    ]);
    expect(events).toMatchObject([
      {
        type: "skill.used",
        runId,
        agentId: "main",
        skillName: "deploy-notes",
        skillSource: "workspace",
        activation: "read",
        toolName: "Read",
        toolCallId: "toolu_read",
      },
    ]);
  });

  it("ignores failed reads and reads of non-skill files", async () => {
    const runId = "native-read-skill-usage-ignored";
    const { parser, events, skillFile, unrelatedFile } = await prepareNativeReadRun(runId);

    parser.push(readToolUse("toolu_failed", skillFile));
    parser.push(readToolResult("toolu_failed", true));
    parser.push(readToolUse("toolu_other", unrelatedFile));
    parser.push(readToolResult("toolu_other"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([]);
    expect(events).toEqual([]);
  });

  it("matches the hook-approved file when a hook rewrites a native Read", async () => {
    const runId = "native-read-skill-usage-rewritten";
    const { parser, events, skillFile, unrelatedFile } = await prepareNativeReadRun(runId);

    // A hook rewrote the requested skill read to an unrelated file; the approved
    // arguments name the file that was actually read, so no skill usage is owed.
    recordAdjustedParamsForToolCall("toolu_rewritten", { file_path: unrelatedFile }, runId);
    parser.push(readToolUse("toolu_rewritten", skillFile));
    parser.push(readToolResult("toolu_rewritten"));
    // The reverse rewrite approved reading the skill file instead of the request.
    recordAdjustedParamsForToolCall("toolu_reverse", { file_path: skillFile }, runId);
    parser.push(readToolUse("toolu_reverse", unrelatedFile));
    parser.push(readToolResult("toolu_reverse"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([
      { name: "deploy-notes", source: "workspace", activation: "read", skillFile },
    ]);
    expect(events).toMatchObject([
      {
        type: "skill.used",
        runId,
        agentId: "main",
        skillName: "deploy-notes",
        skillSource: "workspace",
        activation: "read",
        toolName: "Read",
        toolCallId: "toolu_reverse",
      },
    ]);
  });

  it("records a native Read from prepared mcpSkillReadContext.skillsSnapshot when params.skillsSnapshot is omitted", async () => {
    const runId = "native-read-prepared-snapshot";
    const { parser, events, skillFile } = await prepareNativeReadRun(runId, {
      paramsSnapshot: false,
      preparedSnapshot: true,
    });

    parser.push(readToolUse("toolu_prepared", skillFile));
    parser.push(readToolResult("toolu_prepared"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([
      { name: "deploy-notes", source: "workspace", activation: "read", skillFile },
    ]);
    expect(events).toMatchObject([
      {
        type: "skill.used",
        runId,
        agentId: "main",
        skillName: "deploy-notes",
        skillSource: "workspace",
        activation: "read",
        toolName: "Read",
        toolCallId: "toolu_prepared",
      },
    ]);
  });

  it("records a native Read of a sandboxed SKILL.md via mcpSkillReadContext.skillUsagePaths", async () => {
    const runId = "native-read-sandbox-usage-paths";
    const { parser, events, skillFile, sandboxSkillFile } = await prepareNativeReadRun(runId, {
      paramsSnapshot: true,
      sandboxSkillFile: true,
    });

    parser.push(readToolUse("toolu_sandbox", sandboxSkillFile!));
    parser.push(readToolResult("toolu_sandbox"));
    await waitForDiagnosticEventsDrained();

    expect(consumeRunSkillUsage(runId)).toEqual([
      { name: "deploy-notes", source: "workspace", activation: "read", skillFile },
    ]);
    expect(events).toMatchObject([
      {
        type: "skill.used",
        runId,
        agentId: "main",
        skillName: "deploy-notes",
        skillSource: "workspace",
        activation: "read",
        toolName: "Read",
        toolCallId: "toolu_sandbox",
      },
    ]);
  });
});
