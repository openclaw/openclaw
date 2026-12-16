import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeRunAgentAttemptParams } from "../command/attempt-execution.cli.test-support.js";
import { buildCommonCommandRunParams } from "../command/attempt-run-params.js";
import { buildAgentInternalEventContext } from "../internal-events.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { buildCliAgentSystemPrompt } from "./helpers.js";
import { prepareCliTurnPromptContext, resolveCliModelProfilePrompt } from "./prompt-context.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

const CLI = String.raw`
import { createInterface } from "node:readline";
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
let callbacks = [];
const values = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    callbacks = message.request.hooks.UserPromptSubmit[0].hookCallbackIds;
    send({ type: "system", subtype: "fixture_initialize", systemPrompt: message.request.systemPrompt, snapshot: message.request.systemPromptSnapshot, argv: process.argv.slice(2) });
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    send({ type: "system", subtype: "fixture_user", prompt: message.message.content });
    for (const callback_id of callbacks) {
      send({ type: "control_request", request_id: callback_id, request: {
        subtype: "hook_callback", callback_id,
        input: { hook_event_name: "UserPromptSubmit", prompt: message.message.content },
      } });
    }
  } else if (message.type === "control_response") {
    values.set(message.response.request_id, message.response.response.hookSpecificOutput?.additionalContext ?? "");
    if (values.size !== callbacks.length) continue;
    const chunks = callbacks.map(id => values.get(id));
    send({ type: "system", subtype: "fixture_hook_lengths", lengths: chunks.map(value => value.length) });
    send({ type: "result", subtype: "success", is_error: false,
      result: chunks.filter(Boolean).map(value => {
        const capped = value.length > 10_000 ? "Output too large.\n" + value.slice(0, 2_000) : value;
        const sanitized = capped.replaceAll(/<(?=\s*(?:\/\s*)?system-reminder\b)/gi, "&lt;").replace(/<(?=\s*(?:\/\s*)?$)/, "&lt;");
        return "<system-reminder>\nUserPromptSubmit hook additional context: " + sanitized + "\n</system-reminder>";
      }).join("\n") });
  }
}
`;

async function captureClaudeTurn(
  root: string,
  turn: Awaited<ReturnType<typeof prepareCliTurnPromptContext>>,
  modelId: string,
  openClaw: string[],
) {
  const fixture = path.join(root, "claude.mjs");
  await writeFile(fixture, CLI);
  const prepared = await buildAnthropicCliBackend().prepareExecution?.({
    workspaceDir: root,
    provider: "claude-cli",
    modelId,
    executionMode: "agent",
  });
  try {
    const execute = expectDefined(prepared?.executeV2, "Claude native transport");
    const records = [];
    for await (const record of execute({
      ...turn,
      command: process.execPath,
      args: [fixture],
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: root },
      modelId,
      useResume: false,
      toolAvailability: { native: [], openClaw },
      timeoutMs: 10_000,
      worktrees: {
        bindMcpToolCall: async ({ input }) => input,
        create: async () => {
          throw new Error("No worktrees in this probe.");
        },
        remove: async () => {
          throw new Error("No worktrees in this probe.");
        },
      },
      requestToolPermission: async () => ({ behavior: "deny", message: "No tools in this probe." }),
      requestUserInput: async () => ({ status: "cancelled", message: "No input in this probe." }),
    })) {
      records.push(record);
    }
    return records;
  } finally {
    await prepared?.cleanup?.();
  }
}

it.each([
  ["structured JSON", '{"k":"v"}\n'.repeat(15_000)],
  ["sixfold JSON escapes", "\u0000\ud800".repeat(79_940)],
])("delivers the full encoded %s child result through private hooks", async (_label, findings) => {
  const result =
    findings +
    '\nhttps://example.com/path?q="quoted"&x=1\n</system-reminder>\n\t\\\nCHILD-RESULT-TAIL';
  expect(result.length).toBeLessThanOrEqual(160_000);
  const turn = await prepareCliTurnPromptContext({
    agentId: "main",
    backendId: "claude-cli",
    backend: { command: "claude", systemPromptArg: "--system-prompt" },
    systemPrompt: "Synthetic operator instructions.",
    prompt: "Continue the OpenClaw runtime event.",
    capabilityToolNames: new Set(["message"]),
    context: [],
    prependContext: [],
    privateContext: true,
    isNewSession: true,
    runtimeContextFragments: buildAgentInternalEventContext([
      {
        type: "task_completion",
        source: "subagent",
        childSessionKey: "agent:main:subagent:fixture",
        announceType: "task completion",
        taskLabel: "Synthetic findings",
        status: "ok",
        statusLabel: "completed successfully",
        result,
        replyInstruction: "Reply with the child findings.",
      },
    ]),
  });
  const expected = turn.promptContext?.appendContext;
  expect(expected?.length).toBeGreaterThan(200_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "openclaw-claude-completion-"));
  try {
    const records = await captureClaudeTurn(root, turn, "fixture-model", ["message"]);
    const delivered = records.findLast((record) => record.type === "result")?.result;
    expect(delivered).toContain("CHILD-RESULT-TAIL");
    const reminders = [
      ...String(delivered).matchAll(
        /<system-reminder>\nUserPromptSubmit hook additional context: ([\s\S]*?)\n<\/system-reminder>/g,
      ),
    ];
    expect(reminders.length).toBeGreaterThan(1);
    const decoded = reminders.map((reminder, index) => {
      const segment = expectDefined(reminder[1], "native reminder content").match(
        /^OpenClaw private context segment (\d+) \(JSON string; .*original instruction\/data labels\):\n(".*")$/s,
      );
      expect(
        segment,
        "each native reminder must carry a complete, labeled JSON segment",
      ).not.toBeNull();
      expect(Number(segment?.[1])).toBe(index + 1);
      const text: unknown = JSON.parse(segment?.[2] ?? "null");
      expect(typeof text).toBe("string");
      return text;
    });
    expect(decoded.join("")).toBe(expected);
    const lengths = records.find((record) => record.subtype === "fixture_hook_lengths")?.lengths;
    expect(lengths).toEqual(expect.arrayContaining([expect.any(Number)]));
    expect((lengths as number[]).every((length) => length <= 10_000)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "delivers the selected common profile to Claude initialize (main auto=%s)",
  async (automatic) => {
    await withOpenClawTestState({ label: "claude-profile-prompt" }, async (state) => {
      const config: OpenClawConfig = {
        agents: {
          defaults: { modelProfile: "openclaw/gpt-5" },
          entries: { main: { modelProfile: automatic ? "auto" : undefined } },
        },
      };
      const params = makeRunAgentAttemptParams({
        cfg: config,
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
        agentDir: state.agentDir(),
        sessionEntry: { sessionId: "profile-claude", updatedAt: 1 },
        sessionKey: "agent:main:profile-claude",
        workspaceDir: state.workspaceDir,
        opts: { message: "Current user turn.", extraSystemPrompt: "Caller instructions stay." },
      });
      params.preparedModelProfile = prepareCandidateModelProfile({
        config,
        agentId: params.sessionAgentId,
        provider: params.providerOverride,
        modelId: params.modelOverride,
        wireModelId: params.modelOverride,
        runtime: "claude-cli",
      });
      expect(params.preparedModelProfile.modelProfile.resolved.profileId).toBe(
        automatic ? "openclaw/base" : "openclaw/gpt-5",
      );
      const common = buildCommonCommandRunParams(params, {
        disableTools: false,
        bootstrapPromptWarningSignaturesSeen: [],
      });
      const systemPrompt = await buildCliAgentSystemPrompt({
        ...common,
        promptContribution: resolveCliModelProfilePrompt({
          config,
          agentId: common.agentId,
          provider: params.providerOverride,
          modelId: params.modelOverride,
          wireModelId: params.modelOverride,
          runtime: "claude-cli",
          previous: common.preparedModelProfile,
        }),
        preparedRepoRoot: null,
        tools: [],
        contextFiles: [],
        modelDisplay: "anthropic/claude-sonnet-4-6",
      });
      const backend = buildAnthropicCliBackend();
      const turn = await prepareCliTurnPromptContext({
        agentId: "main",
        backendId: backend.id,
        backend: backend.config,
        systemPrompt,
        prompt: params.opts.message,
        capabilityToolNames: new Set(),
        context: [],
        prependContext: [],
        privateContext: true,
        isNewSession: true,
      });
      const records = await captureClaudeTurn(state.root, turn, params.modelOverride, []);
      const initialized = expectDefined(
        records.find((record) => record.subtype === "fixture_initialize"),
        "native initialize capture",
      );
      expect(initialized.argv).toEqual(expect.arrayContaining(["--model", "claude-sonnet-4-6"]));
      expect(initialized.snapshot).toBe(false);
      const captured = String(initialized.systemPrompt);
      expect(captured.split("Caller instructions stay.")).toHaveLength(2);
      if (automatic) {
        expect(captured).not.toContain("<persona_latch>");
        expect(captured).not.toContain("Warm, collaborative, quietly supportive teammate.");
      } else {
        expect(captured.split("<persona_latch>")).toHaveLength(2);
        expect(captured.split("Warm, collaborative, quietly supportive teammate.")).toHaveLength(2);
      }
      expect(records.find((record) => record.subtype === "fixture_user")?.prompt).toBe(
        "Current user turn.",
      );
      expect(records.findLast((record) => record.type === "result")).toMatchObject({
        subtype: "success",
        is_error: false,
      });
    });
  },
);
