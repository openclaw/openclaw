import { beforeEach, expect, it, vi } from "vitest";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { buildCommandContext } from "./commands-context.js";
import { handleInlineActions } from "./get-reply-inline-actions.js";
import {
  createHandleInlineActionsInput,
  createTypingController,
} from "./get-reply-inline-actions.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

const execute = vi.hoisted(() => vi.fn());

// mock-isolation: Keep command dispatch and parsing real; isolate the external shell.
vi.mock("../../agents/bash-tools.js", () => ({
  createExecTool: () => ({ execute }),
}));

beforeEach(() => {
  execute.mockReset().mockResolvedValue({
    content: [{ type: "text", text: "fixture output" }],
    details: { status: "completed", exitCode: 0, aggregated: "fixture output" },
  });
});

function bashInput(
  body: string,
  options: {
    authorized?: boolean;
    group?: boolean;
    literal?: boolean;
    enabled?: boolean;
    mentionPatterns?: string[];
  } = {},
) {
  const {
    authorized = true,
    group = body.startsWith("@bot"),
    literal = false,
    enabled = true,
    mentionPatterns = ["@bot"],
  } = options;
  const cfg = {
    commands: { bash: enabled, text: true },
    messages: { groupChat: { mentionPatterns } },
  };
  const ctx = buildTestCtx({
    Body: body,
    CommandBody: body,
    CommandAuthorized: authorized,
    CommandInterpretationSuppressed: literal,
    ChatType: group ? "group" : "direct",
    WasMentioned: group,
  });
  const command = buildCommandContext(
    { ctx, cfg, agentId: "main", isGroup: group, triggerBodyNormalized: body },
    { ownerList: [], senderIsOwner: authorized, isAuthorizedSender: authorized },
  );
  return createHandleInlineActionsInput({
    ctx,
    command,
    typing: createTypingController(),
    cleanedBody: body,
    overrides: {
      cfg,
      isGroup: group,
      sessionKey: "agent:main:main",
      allowTextCommands: true,
      elevatedEnabled: true,
      elevatedAllowed: true,
    },
  });
}

it.each([
  ["! printf fixture", "printf fixture"],
  ["!(printf fixture)", "(printf fixture)"],
  ["! ?!? printf fixture", "?!? printf fixture"],
  ["/bash printf fixture", "printf fixture"],
  ["@bot ! printf fixture", "printf fixture"],
  ["![ -f fixture ]", "[ -f fixture ]"],
])("dispatches %s through the bash handler before a model turn", async (body, command) => {
  const result = await handleInlineActions(bashInput(body));
  expect(result).toMatchObject({
    kind: "reply",
    reply: { text: expect.stringContaining("fixture output") },
  });
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    "chat-bash",
    expect.objectContaining({ command }),
  );
  if (result.kind !== "reply" || !result.reply || Array.isArray(result.reply)) {
    throw new Error("Expected a command reply");
  }
  expect(getReplyPayloadMetadata(result.reply)).toMatchObject({ commandReply: true });
});

it.each(["!poll", "!stop", "/bash poll", "@bot ! poll"])(
  "handles %s without executing a shell",
  async (body) => {
    expect(await handleInlineActions(bashInput(body))).toMatchObject({
      kind: "reply",
      reply: { text: "⚙️ No active bash job." },
    });
    expect(execute).not.toHaveBeenCalled();
  },
);

it.each([
  { body: "!", enabled: true, text: "⚙️ Usage:" },
  { body: "! printf fixture", enabled: false, text: "bash is disabled" },
])("reports $text without running a shell", async ({ body, enabled, text }) => {
  expect(await handleInlineActions(bashInput(body, { enabled }))).toMatchObject({
    kind: "reply",
    reply: { text: expect.stringContaining(text) },
  });
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  { body: "![diagram](https://example.com/diagram.png)", enabled: true },
  { body: "![diagram](https://example.com/diagram.png)", enabled: false },
  { body: "![nested [diagram]][figure]", enabled: true },
  { body: "![nested [diagram]][figure]", enabled: false },
  { body: "@bot! What happened?", enabled: false },
  { body: "ordinary message" },
  { body: "hello ! poll" },
  { body: "explain !poll" },
  { body: "! printf fixture", authorized: false },
  { body: "! printf fixture", literal: true },
  { body: "!?? Really?", enabled: false },
  { body: "!!!", enabled: false },
  { body: "!!!", enabled: true },
  { body: "!?", enabled: true },
  { body: "!?!", enabled: true },
  { body: "!?!? printf fixture", enabled: true },
  { body: "@bot !?", group: true },
  { body: "@bot !!!", group: true },
])("keeps non-command or gated input out of the shell: $body", async ({ body, ...options }) => {
  const params = bashInput(body, options);
  const thinkingCatalog = vi.fn(() => []);
  Object.defineProperty(params, "thinkingCatalog", { enumerable: true, get: thinkingCatalog });
  expect(await handleInlineActions(params)).toMatchObject({ kind: "continue" });
  if (body === "ordinary message") {
    expect(thinkingCatalog).not.toHaveBeenCalled();
  }
  expect(execute).not.toHaveBeenCalled();
});

it.each(["\\bSean\\b", "\\bSean\\b\\s*"])(
  "routes group mention punctuation to chat and separated bangs to commands: %s",
  async (mentionPattern) => {
    const input = (body: string) =>
      bashInput(body, { enabled: false, group: true, mentionPatterns: [mentionPattern] });
    expect(await handleInlineActions(input("Sean! What happened?"))).toMatchObject({
      kind: "continue",
    });
    expect(await handleInlineActions(input("Sean!? Really?"))).toMatchObject({ kind: "continue" });
    expect(await handleInlineActions(input("Sean!?!"))).toMatchObject({ kind: "continue" });
    expect(await handleInlineActions(input("Sean ! echo hello"))).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("bash is disabled") },
    });
    expect(await handleInlineActions(input("Sean!poll"))).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("bash is disabled") },
    });
    expect(execute).not.toHaveBeenCalled();
  },
);
