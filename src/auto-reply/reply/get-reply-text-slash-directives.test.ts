import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadExactSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createDiscordNativeCommandRegistry } from "../../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import { replyDirectiveParams } from "./get-reply-directives.target-session.test-helpers.js";
import { markCompleteReplyConfig } from "./get-reply-fast-path.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

const tempDirs = useSessionStoreTempDirs(afterEach, "openclaw-text-slash-directive-");

beforeEach(() => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "1");
  setActivePluginRegistry(createDiscordNativeCommandRegistry());
});

afterEach(() => resetPluginRuntimeStateForTest());

async function resolveTextSlashDirective(
  body: string,
  options: {
    native?: boolean;
    authorized?: boolean;
    admin?: boolean;
    asMessage?: boolean;
  } = {},
) {
  const { native = false, authorized = true, admin = true } = options;
  const surface = native ? "discord" : "webchat";
  const storePath = path.join(tempDirs.make(), "sessions.json");
  const sessionKey = `agent:main:${surface}:direct:user-1`;
  const ctx = buildTestCtx({
    Body: body,
    CommandBody: body,
    CommandAuthorized: authorized,
    Provider: surface,
    Surface: surface,
    BotUsername: "openclaw",
    GatewayClientScopes: admin ? ["operator.admin"] : [],
    SessionKey: sessionKey,
  });
  if (options.asMessage) {
    ctx.CommandTurn = { kind: "normal", source: "message", authorized: false };
  }
  const sessionEntry = { sessionId: "session-1", updatedAt: 1 };
  await replaceSessionEntry({ sessionKey, storePath }, sessionEntry);
  const read = () => loadExactSessionEntry({ sessionKey, storePath })?.entry;
  const storedBefore = read();
  const result = await resolveReplyDirectives(
    replyDirectiveParams({
      ctx,
      model: "gpt-5.4",
      defaultModel: "gpt-5.4",
      cfg: markCompleteReplyConfig({
        session: { store: storePath },
        commands: native ? { text: false } : undefined,
      }),
      sessionCtx: ctx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      triggerBodyNormalized: body,
      commandAuthorized: authorized,
    }),
  );
  return { result, read, storedBefore };
}

it.each([
  ["--ſession", false],
  ["--ſession", true],
  ["-ſ", false],
  ["--runtime K", false],
] as const)(
  "rejects unconsumed model options before changing the session: %s, as message: %s",
  async (arg, asMessage) => {
    const { result, read, storedBefore } = await resolveTextSlashDirective(
      `/model openai/gpt-5.5 ${arg}`,
      { asMessage },
    );
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: `Unexpected argument "${arg.split(" ")[0]}" for /model.` },
    });
    expect(read()).toEqual(storedBefore);
  },
);

const codeTask = "Please inspect this code:\n```python\nif True:\n    print('a  b')\n```";
it.each([
  String.raw`/model "openai/gpt-5.5"@"openai:work\U0041" -g`,
  String.raw`/model fable@"demo\U0041"`,
  '  /MODEL: fable@""',
])("rejects a malformed profile before selecting a model: %s", async (body) => {
  const { result, read, storedBefore } = await resolveTextSlashDirective(body);
  expect(result).toMatchObject({
    kind: "reply",
    reply: {
      text: "Invalid quoted profile for /model. Fix the account quoting and retry, or omit the account suffix.",
    },
  });
  expect(read()).toEqual(storedBefore);
});

it("ignores mixed model information metadata without persisting it", async () => {
  const body = "/model list@work --runtime codex -g Review this";
  for (const authorized of [true, false]) {
    const { result, read, storedBefore } = await resolveTextSlashDirective(body, {
      admin: false,
      authorized,
    });
    expect(result).toMatchObject({
      kind: "continue",
      result: {
        cleanedBody: expect.stringContaining("Review this"),
        directives: {
          hasModelDirective: false,
        },
      },
    });
    expect(read()).toEqual(storedBefore);
  }
});

it.each([
  [
    "  /exec@openclaw security=full ask=off\n",
    "Review  this:\n```python\n    print('a  b')\n```",
    { execOverrides: { security: "full", ask: "off" } },
    undefined,
  ],
  ["", "/unknown@openclaw explain  this\n    unchanged", {}, undefined],
  ["/verbose@openclaw:\r\n", "    if ready:\n        run('a  b')  \n", {}, undefined],
  ["/think: high\n", codeTask, { resolvedThinkLevel: "high" }, "thinkingLevel"],
  [
    "/think high ",
    String.raw`Explain why /model fable@"demo\U0041" fails`,
    { resolvedThinkLevel: "high", directives: { hasModelDirective: false } },
    "thinkingLevel",
  ],
  ["/think extra high\n", codeTask, { resolvedThinkLevel: "xhigh" }, "thinkingLevel"],
  ["/fast on ", codeTask, { resolvedFastMode: true, resolvedFastModeOverride: true }, "fastMode"],
] as const)("preserves addressed task bytes after %s", async (prefix, task, expected, field) => {
  const { result, read, storedBefore } = await resolveTextSlashDirective(`${prefix}${task}`);
  assert(result.kind === "continue", "expected the directive task to continue");
  const levels = field ? await result.result.resolveModelLevels() : {};
  expect({ ...result.result, ...levels }).toMatchObject({ cleanedBody: task, ...expected });
  if (field) {
    expect(read()).toEqual(storedBefore);
  }
});

it.each([
  ["host=gateway", expect.stringContaining("Exec defaults set (host=gateway)."), "gateway"],
  ["gateway", 'Unexpected argument "gateway" for /exec.', undefined],
] as const)("validates addressed exec arguments: %s", async (args, text, host) => {
  const { result, read } = await resolveTextSlashDirective(`/exec@openclaw: ${args}`);
  expect(result).toMatchObject({ kind: "reply", reply: { text } });
  if (host) {
    expect(read()?.execHost).toBe(host);
  }
});

it("applies all text directives separated by newlines", async () => {
  const { result, read } = await resolveTextSlashDirective("/verbose full\n/reasoning off");
  expect(result).toMatchObject({ kind: "reply" });
  expect(read()).toMatchObject({ verboseLevel: "full", reasoningLevel: "off" });
});

it("preserves text exec commands when text routing is disabled on a native surface", async () => {
  const body = "/exec host=gateway";
  const { result, read } = await resolveTextSlashDirective(body, { native: true });
  expect(result).toMatchObject({ kind: "continue", result: { cleanedBody: body } });
  expect(read()?.execHost).toBeUndefined();
});

it.each([undefined, "off"] as const)(
  "queries the selected model with the target agent's defaults and saved effort %s",
  async (thinkingLevel) => {
    const body = "/model fixture/new -s\n/think";
    const sessionKey = "agent:ops:webchat:direct:user-1";
    const ctx = buildTestCtx({
      Body: body,
      CommandBody: body,
      CommandAuthorized: true,
      SessionKey: sessionKey,
      Provider: "webchat",
      Surface: "webchat",
      GatewayClientScopes: ["operator.admin"],
    });
    const sessionEntry = { sessionId: "target", updatedAt: 1, thinkingLevel };
    const models = {
      "fixture/old": { params: { thinking: "off" } },
      "fixture/new": { params: { thinking: "high" } },
    };
    const result = await resolveReplyDirectives(
      replyDirectiveParams({
        ctx,
        sessionCtx: ctx,
        sessionEntry,
        sessionKey,
        agentId: "ops",
        sessionStore: { [sessionKey]: sessionEntry },
        storePath: undefined,
        cfg: markCompleteReplyConfig({
          agents: { entries: { ops: { models } } },
          plugins: { enabled: false },
        }),
        provider: "fixture",
        defaultProvider: "fixture",
        model: "old",
        defaultModel: "old",
        commandAuthorized: true,
        triggerBodyNormalized: body,
        preparedModelCatalog: {
          routeVariants: [],
          entries: ["old", "new"].map((id) => ({
            provider: "fixture",
            id,
            name: id,
            reasoning: true,
            compat: { thinkingLevels: ["off", "high"], defaultThinkingLevel: "off" },
          })),
        },
      }),
    );
    expect(result).toMatchObject({
      kind: "reply",
      reply: {
        text: expect.stringContaining(`Current thinking level: ${thinkingLevel ?? "high"}.`),
      },
    });
    expect(sessionEntry).toEqual({ sessionId: "target", updatedAt: 1, thinkingLevel });
  },
);
