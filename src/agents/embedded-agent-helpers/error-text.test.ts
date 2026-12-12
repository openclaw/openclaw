import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePreparedSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { formatAssistantErrorText, formatUserFacingAssistantErrorText } from "./error-text.js";

const { toolPolicyAuditInfo } = vi.hoisted(() => ({ toolPolicyAuditInfo: vi.fn() }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: toolPolicyAuditInfo,
    warn: vi.fn(),
  }),
}));

describe("formatAssistantErrorText streaming JSON parse classification", () => {
  beforeEach(() => {
    toolPolicyAuditInfo.mockClear();
  });

  const repeatLimitFallback =
    "OpenClaw stopped this turn: the model repeated the same tool call too many times. Send a new message to continue.";
  const namedRepeatLimit =
    "OpenClaw stopped this turn: the model called probe with the same arguments 20 times in a row. Send a new message to continue.";
  it.each([
    [namedRepeatLimit, "tool_repeat_limit", namedRepeatLimit],
    [namedRepeatLimit + "\n", "tool_repeat_limit", repeatLimitFallback],
    ["private tool diagnostics", "tool_repeat_limit", repeatLimitFallback],
    ["HTTP 503 temporary failure", "tool_repeat_limit", repeatLimitFallback],
    [
      "HTTP 503 temporary failure",
      "openclaw_repetitive_output",
      "Repetitive output stopped. Shorten or rephrase your request before retrying.",
    ],
    ["request timed out", undefined, "LLM request timed out."],
    ["LLM request timed out.", undefined, "LLM request timed out."],
  ])("preserves safe user-facing copy for %s (%s)", (errorMessage, errorCode, expected) => {
    const message = makeAssistantMessageFixture({ errorMessage, errorCode });
    expect(formatUserFacingAssistantErrorText(message)).toBe(expected);
  });

  const parseError =
    "Expected ',' or '}' after property value in JSON at position 334 (line 1 column 335)";
  it.each([
    [parseError, parseError],
    [
      '{"type":"error","error":{"type":"invalid_request_error","message":"Expected value in JSON at position 12 for messages.0.content"}}',
      "LLM request rejected: Expected value in JSON at position 12 for messages.0.content",
    ],
  ])("preserves non-streaming syntax diagnostics for %s", (errorMessage, expected) => {
    expect(formatAssistantErrorText(makeAssistantMessageFixture({ errorMessage }))).toBe(expected);
  });

  it("asks for a retry when the account authorization is temporarily unavailable", () => {
    const message = makeAssistantMessageFixture({
      errorMessage: "MCP authorization state is temporarily unavailable",
      errorCode: "MCP_AUTHORIZATION_UNAVAILABLE",
    });
    expect(formatUserFacingAssistantErrorText(message)).toBe(
      "The account's authorization is still settling. Try again in a moment.",
    );
  });

  it("names the next step when the provider rejected earlier history", () => {
    const errorMessage =
      '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.tool_result: all content must be type `text` if `is_error` is true"}}';
    const message = makeAssistantMessageFixture({ errorMessage });
    const plain = formatUserFacingAssistantErrorText(message);
    expect(
      formatUserFacingAssistantErrorText({ ...message, rejectedEarlierItem: "messages.1" }),
    ).toBe(
      `${plain}\n\nThe provider rejected an earlier message in this conversation, so every new message fails the same way. Use /reset to start fresh.`,
    );
    expect(plain).toMatch(/tool\\?_result/u);
  });

  it.each([
    {
      sessionKey: "agent:main:mobilechat:g1",
      agentId: "main",
      mode: "non-main" as const,
      agentMode: undefined,
      modeKey: "agents.defaults.sandbox.mode",
    },
    {
      sessionKey: "global",
      agentId: "worker",
      mode: "all" as const,
      agentMode: undefined,
      modeKey: "agents.defaults.sandbox.mode",
    },
    {
      sessionKey: "agent:worker:main",
      agentId: "worker",
      mode: "off" as const,
      agentMode: "all" as const,
      modeKey: "agents.entries.worker.sandbox.mode",
    },
  ])(
    "audits a sandbox tool-policy block once per assistant error for $sessionKey",
    ({ sessionKey, agentId, mode, agentMode, modeKey }) => {
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { sandbox: { mode, scope: "agent" } },
          entries: { main: {}, worker: { sandbox: { mode: agentMode } } },
        },
        tools: { sandbox: { tools: { deny: ["browser"] } } },
      };
      const msg = makeAssistantMessageFixture({ errorMessage: "unknown tool: browser" });
      const sandboxRuntime = resolvePreparedSandboxRuntimeStatus({
        cfg,
        sessionKey,
        agentId,
        preparedSessionEntry: null,
      });
      const options = { cfg, sessionKey, agentId, sandboxRuntime };

      expect(formatAssistantErrorText(msg, options)).toContain(`--agent ${agentId}`);
      expect(formatAssistantErrorText(msg, options)).toContain(
        'Tool "browser" blocked by sandbox tool policy',
      );

      expect(formatAssistantErrorText(msg, options)).toContain(
        `Fix:\n- Remove "browser" from tools.sandbox.tools.deny.\n- ${modeKey}=off (disable sandbox)`,
      );

      expect(toolPolicyAuditInfo).toHaveBeenCalledTimes(1);
      expect(toolPolicyAuditInfo).toHaveBeenCalledWith(
        "sandbox tool policy blocked browser via tools.sandbox.tools.deny; matched browser",
        {
          tool: "browser",
          ruleKind: "deny",
          ruleSource: "global",
          configKey: "tools.sandbox.tools.deny",
          matchedRule: "browser",
          sandboxMode: agentMode ?? mode,
        },
      );
    },
  );
});
