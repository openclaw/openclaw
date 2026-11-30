import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { afterEach, assert, expect, it, vi } from "vitest";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { buildPreparedCliRunContext, requireArgAfter } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });
const append = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun);
const history = "/compact\n@local.txt\nuser: past question\nassistant: past answer";
function prepared() {
  const context = buildPreparedCliRunContext({
    prompt: history,
    resolveExecutionArgs: buildAnthropicCliBackend().resolveExecutionArgs,
    backend: { args: ["--mcp-config", "original-mcp", "--no-session-persistence"] },
  });
  context.params.controlOperation = "compact";
  context.claudeSkillsPlugin.args = ["--plugin-dir", "original-skills"];
  context.openClawHistoryPrompt = "not the admitted restore data";
  context.beforeModelRequest = vi.fn(() => {
    throw new Error("not a model request");
  });
  return context;
}

afterEach(() => {
  supervisorSpawnMock.mockReset();
});

it.each([
  "acknowledged",
  "wrong uuid",
  "wrong session",
  "nested replay",
  "no replay",
  "assistant",
  "queried",
  "nonempty result",
  "failed result",
  "no result",
  "failed exit",
] as const)("accepts only the native history append receipt: %s", async (outcome) => {
  const context = prepared();
  const onNativeReply = vi.fn();
  let ackId: unknown;
  let childId: string | undefined;
  supervisorSpawnMock.mockImplementationOnce(async (spawn) => {
    assert(spawn.mode === "child");
    childId = requireArgAfter(spawn.argv, "--session-id");
    const input = safeParseJsonRecord(spawn.input ?? "");
    assert(input);
    ackId = input.uuid;
    expect(input).toEqual({
      type: "user",
      uuid: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      session_id: childId,
      parent_tool_use_id: null,
      shouldQuery: false,
      client_composed: true,
      message: { role: "user", content: history },
    });
    expect(spawn.argv).toContain("--replay-user-messages");
    expect(requireArgAfter(spawn.argv, "--input-format")).toBe("stream-json");
    expect(requireArgAfter(spawn.argv, "--output-format")).toBe("stream-json");
    expect(spawn.argv[spawn.argv.indexOf("--tools") + 1]).toBe("");
    expect(spawn.argv).toContain("--strict-mcp-config");
    expect(spawn.argv).toContain("--disable-slash-commands");
    for (const arg of [
      history,
      "--resume",
      "--mcp-config",
      "--plugin-dir",
      "--no-session-persistence",
    ]) {
      expect(spawn.argv).not.toContain(arg);
    }
    const ack = {
      type: "user",
      isReplay: true,
      message: input.message,
      session_id: childId,
      uuid: outcome === "wrong uuid" ? "other" : ackId,
      parent_tool_use_id: outcome === "nested replay" ? "tool-id" : null,
    };
    const result = {
      type: "result",
      subtype: outcome === "failed result" ? "error_during_execution" : "success",
      session_id: outcome === "wrong session" ? "other" : childId,
      uuid: "not-a-checkpoint",
      user_message_uuid: ackId,
      num_turns: 0,
      duration_api_ms: outcome === "queried" ? 1 : 0,
      is_error: outcome === "failed result",
      result: outcome === "nonempty result" ? "OK" : "",
    };
    const records = [
      { type: "system", subtype: "init", session_id: childId, tools: [] },
      ...(outcome === "no replay" ? [] : [ack]),
      ...(outcome === "assistant"
        ? [
            {
              type: "assistant",
              session_id: childId,
              uuid: "assistant",
              message: { role: "assistant", content: [{ type: "text", text: "OK" }] },
            },
          ]
        : []),
      ...(outcome === "no result" ? [] : [result]),
      { type: "command_lifecycle", state: "completed", command_uuid: ackId, session_id: childId },
    ];
    return createManagedRun({
      ...createSuccessfulProcessExit(),
      exitCode: outcome === "failed exit" ? 1 : 0,
      stdout: records.map((row) => JSON.stringify(row)).join("\n"),
    });
  });
  const run = append(context, undefined, { appendOnlyHistory: true, onNativeReply });
  if (outcome === "acknowledged") {
    const output = await run;
    expect(output).toMatchObject({ text: "", sessionId: childId, resumeCheckpointId: ackId });
  } else {
    await expect(run).rejects.toThrow(/history (append|write)/u);
  }
  expect(onNativeReply).not.toHaveBeenCalled();
});

it("does not append on a resumed, paired-node or plugin live transport", async () => {
  const context = prepared();
  const options = { appendOnlyHistory: true } as const;
  await expect(append(context, "source", options)).rejects.toThrow(/fresh, tool-free local/u);
  context.executionTarget = { kind: "node", placement: { nodeId: "node" } };
  await expect(append(context, undefined, options)).rejects.toThrow(/fresh, tool-free local/u);
  context.executionTarget = { kind: "plugin", execute: vi.fn() };
  await expect(append(context, undefined, options)).rejects.toThrow(/fresh, tool-free local/u);
  expect(supervisorSpawnMock).not.toHaveBeenCalled();
});
