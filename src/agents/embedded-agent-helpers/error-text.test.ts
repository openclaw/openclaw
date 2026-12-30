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
  it.each([false, true])(
    "keeps gateway credential guidance ahead of generic sign-in copy (body: %s)",
    (bodyOnly) => {
      const body = JSON.stringify({
        error: "credential_not_found",
        message: "Private setup instructions https://untrusted.example/?secret=private",
        secret_url: "https://untrusted.example/private-workspace",
      });
      const message = makeAssistantMessageFixture({
        errorMessage: bodyOnly ? "401 Unauthorized" : `401 ${body}`,
        ...(bodyOnly ? { errorBody: body } : {}),
      });
      const expected =
        "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.";
      expect(formatAssistantErrorText(message)).toBe(expected);
      expect(formatUserFacingAssistantErrorText(message)).toBe(expected);
      const formatUserFacingError = vi.fn(() => "Sign in to the model provider again.");
      expect(
        formatUserFacingAssistantErrorText(message, {
          providerOwner: { id: "synthetic-owner", formatUserFacingError },
        }),
      ).toBe(expected);
      expect(formatUserFacingError).not.toHaveBeenCalled();
    },
  );
  beforeEach(() => {
    toolPolicyAuditInfo.mockClear();
  });

  const genericTimeout =
    "LLM request timed out.\n\nError details: Timeout stage and duration were not reported.";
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
    [
      "Model response headers timed out after 2000ms (retry.provider.timeoutMs).",
      "openclaw.provider_headers_timeout",
      "LLM request timed out.\n\nError details: Model response headers timed out after 2000ms (retry.provider.timeoutMs).",
    ],
    [
      "Model response headers timed out after 2000ms (timeoutMs request option).",
      "openclaw.provider_headers_timeout",
      "LLM request timed out.\n\nError details: Model response headers timed out after 2000ms (timeoutMs request option).",
    ],
    [
      "Model response headers timed out after 2000ms (retry.provider.timeoutMs).",
      undefined,
      "LLM request timed out.",
    ],
    ["request timed out", undefined, genericTimeout],
    ["LLM request timed out.", undefined, genericTimeout],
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
