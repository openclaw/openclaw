import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createOAuthRefreshCredential } from "../../agents/auth-profiles/credential-fixtures.test-support.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import {
  activateStandalonePreparedModelRuntime,
  retirePreparedModelRuntimeAgent,
} from "../../agents/prepared-model-runtime.js";
import {
  loadExactSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createDiscordNativeCommandRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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
    storePath?: string;
    saved?: Partial<SessionEntry>;
    allowModels?: string[];
    selection?: { agentDir: string; workspaceDir: string; provider: string; model: string };
    operatorDefault?: { provider: string; model: string };
  } = {},
) {
  const { native = false, authorized = true, admin = true } = options;
  const surface = native ? "discord" : "webchat";
  const storePath = options.storePath ?? path.join(tempDirs.make(), "sessions.json");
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
  const sessionEntry = { sessionId: "session-1", updatedAt: 1, ...options.saved };
  await replaceSessionEntry({ sessionKey, storePath }, sessionEntry);
  const read = () => loadExactSessionEntry({ sessionKey, storePath })?.entry;
  const storedBefore = read();
  const { selection, operatorDefault } = options;
  const primary = selection && `${selection.provider}/${selection.model}`;
  const allowed = operatorDefault && `${operatorDefault.provider}/${operatorDefault.model}`;
  const cfg = markCompleteReplyConfig({
    session: { store: storePath },
    ...(selection && primary
      ? {
          agents: {
            defaults: {
              model: { primary },
              ...(options.allowModels ? { modelPolicy: { allow: options.allowModels } } : {}),
              models: { [primary]: { alias: "current" }, ...(allowed ? { [allowed]: {} } : {}) },
            },
          },
          plugins: {
            allow: [selection.provider, ...(operatorDefault ? [operatorDefault.provider] : [])],
          },
        }
      : {}),
    commands: native ? { text: false } : undefined,
  });
  const result = await resolveReplyDirectives(
    replyDirectiveParams({
      ctx,
      ...selection,
      model: selection?.model ?? "gpt-5.4",
      defaultModel: selection?.model ?? "gpt-5.4",
      defaultProvider: selection?.provider ?? "openai",
      cfg,
      opts: allowed
        ? {
            operatorAuthority: createTestOperatorAuthority({
              profileId: "operator",
              scopes: ["operator.write"],
              modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: [allowed] } }),
            }),
          }
        : undefined,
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
  ["--ſession", false, ""],
  ["--ſession", true, ""],
  ["--runtime", false, ""],
  ["--runtime", true, ""],
  ["--runtime", false, "/think high /verbose on "],
  ["--runtime=", false, ""],
  ["runtime=", false, ""],
  ["harness=", false, ""],
  ["-ſ", false, ""],
  ["--runtime K", false, ""],
] as const)(
  "rejects unconsumed model options before changing the session: %s, as message: %s, prefix: %j",
  async (arg, asMessage, prefix) => {
    const { result, read, storedBefore } = await resolveTextSlashDirective(
      `${prefix}/model openai/gpt-5.5 ${arg}`,
      { asMessage },
    );
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: `Unexpected argument "${arg.split(" ")[0]}" for /model.` },
    });
    expect(read()).toEqual(storedBefore);
  },
);

it.each(["--runtime", "runtime=", "harness="])(
  "does not lose %s errors when qualifying an unknown model",
  async (flag) => {
    const { result, read, storedBefore } = await resolveTextSlashDirective(
      `/model zz-no-such-model-99 ${flag}`,
      { asMessage: true },
    );
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: `Unexpected argument "${flag}" for /model.` },
    });
    expect(read()).toEqual(storedBefore);
  },
);

it.each([
  String.raw`/model "openai/gpt-5.5"@"openai:work\U0041" -g`,
  String.raw`/model fable@"demo\U0041"`,
  String.raw`/think high /model fable@"demo\U0041"`,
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

it("applies a saved account with or without an inline task", async () => {
  await withOpenClawTestState({ label: "switch-model-account" }, async (state) => {
    const provider = "google";
    const options = {
      selection: {
        agentDir: state.agentDir(),
        workspaceDir: state.workspaceDir,
        provider,
        model: "gemini-4-neon",
      },
    };
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "google:key": { type: "api_key", provider, key: "test-key" },
        "google:work+team": createOAuthRefreshCredential({
          provider,
          expires: Date.now() + 3_600_000,
          subscriptionType: "google-ai-ultra",
        }),
        "google:work": createOAuthRefreshCredential({
          provider,
          expires: Date.now() + 3_600_000,
          subscriptionType: "google-ai-ultra",
        }),
      },
    });
    const runtime = {
      agentId: "main",
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
    };
    const cold = await resolveTextSlashDirective("/model @google:work", options);
    expect(cold.result).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("Auth profile set") },
    });
    expect(cold.read()).toMatchObject({ authProfileOverride: "google:work" });
    const quantized = "sample@q4_K_M";
    const changed = await resolveTextSlashDirective(`/model google/${quantized} -s`, {
      selection: { ...options.selection, model: quantized },
      saved: { authProfileOverride: "google:deleted", authProfileOverrideSource: "auto" },
    });
    expect
      .soft(changed.result)
      .toMatchObject({ kind: "reply", reply: { text: expect.stringContaining(quantized) } });
    expect.soft(changed.read()?.authProfileOverride).toBeUndefined();
    await activateStandalonePreparedModelRuntime(
      { ...runtime, config: { plugins: { allow: ["google"] } } },
      { catalogMode: "static" },
    );
    try {
      const standalone = await resolveTextSlashDirective(
        '/model "google/gemini-4-neon"@"google:work+team" -s',
        options,
      );
      expect(standalone.result).toMatchObject({
        kind: "reply",
        reply: { text: expect.stringContaining("Auth profile set to google:work+team") },
      });
      expect(standalone.read()).toMatchObject({
        authProfileOverride: "google:work+team",
        authProfileOverrideSource: "user",
      });
      const compact = await resolveTextSlashDirective(
        "/model google/gemini-4-neon@google:work+team",
        options,
      );
      expect.soft(compact.read()).toMatchObject({
        authProfileOverride: "google:work+team",
        authProfileOverrideSource: "user",
      });
      const example = "Explain this example\n```text\n/model @google:work\n```";
      const literal = await resolveTextSlashDirective(`/think high ${example}`, options);
      expect(literal.result).toMatchObject({ kind: "continue", result: { cleanedBody: example } });
      expect(literal.read()?.authProfileOverride).toBeUndefined();
      const question = "Explain what /model options are available";
      for (const selector of ["@google:work", "google/gemini-4-neon@google:work -s"]) {
        const chat = await resolveTextSlashDirective(`/model ${selector} ${question}`, options);
        expect(chat.result, selector).toMatchObject({
          kind: "continue",
          result: { cleanedBody: question },
        });
        expect(chat.read()?.authProfileOverride).toBe("google:work");
      }
      const task = "Explain ` /model status ` and ` /current `.";
      const { result, read } = await resolveTextSlashDirective(
        `/model @google:work ${task}`,
        options,
      );
      expect(result).toMatchObject({ kind: "continue", result: { cleanedBody: task } });
      expect(read()).toMatchObject({
        authProfileOverride: "google:work",
        authProfileOverrideSource: "user",
      });
      const rejected = { ...options, storePath: path.join(tempDirs.make(), "sessions.json") };
      const expectRejected = async (body: string) => {
        const attempt = await resolveTextSlashDirective(body, rejected);
        expect
          .soft(attempt.result, body)
          .toMatchObject({ kind: "reply", reply: { isError: true } });
        expect.soft(attempt.read(), body).toEqual(attempt.storedBefore);
      };
      for (const selector of [
        "@google:missing",
        "@google:work!",
        '@"google:work"!',
        "google/gemini-4-neon@google:work+team! -s",
        "google/gemini-4-neon@",
        'google/gemini-4-neon@"google:work',
        String.raw`"google/\q"@"google:work"`,
        '@"google:work',
        '"google/gemini-4-neon"@google:work+team',
        'google/gemini-4-neon@"google:work"!',
        'google/gemini-4-neon@"" -s',
        '""@"google:work" -s',
        '"   "@"google:work" -s',
        String.raw`"\u0020"@"google:work" -s`,
        "@",
        '@""',
        "@google:missing /model -s",
        "@google:work /model -s",
        "-s /model @google:work",
        "@google:work /model @google:key",
        "@google:work    /model @google:key",
        "@google:work    /current",
        "@google:work /model gemini-4-neon",
        "@google:work /model google/gemini-4-neon",
        "google/gemini-4-neon@google:work /model -s",
        "-s /model google/gemini-4-neon@google:work",
        'google/gemini-4-neon@"google:work" /model @google:key',
        '"google/gemini-4-neon"@"google:work" /current',
        "@google:work /default",
        "@google:work /current",
        "@google:work ` /model status ` /model @google:key",
      ]) {
        await expectRejected(`/model ${selector} summarize this`);
      }
      for (const flag of ["--runtime", "runtime=", "harness=", "-s --runtime", "--runtime="]) {
        await expectRejected(`/model @google:work ${flag}`);
        await expectRejected(`/model @google:work /model ${flag}`);
        await expectRejected(`/model google/gemini-4-neon@google:work+team ${flag}`);
      }
      for (const conflictBody of [
        "/default /model @google:work",
        "/current /model @google:work",
        "/current /model google/gemini-4-neon@google:work",
      ]) {
        await expectRejected(`${conflictBody} summarize this`);
      }
      for (const selector of [
        "@google:work summarize this",
        "google/gemini-4-argon@google:work",
        "google/gemini-4-argon@google:work -s summarize this",
        "google/gemini-4-argon@google:work -s",
      ]) {
        const incompatible = await resolveTextSlashDirective(`/model ${selector}`, {
          selection: { ...options.selection, model: "gemini-4-argon" },
        });
        expect(incompatible.result, selector).toMatchObject({
          kind: "reply",
          reply: {
            isError: true,
            text: expect.stringContaining("cannot use google/gemini-4-argon"),
          },
        });
        expect(incompatible.read()).toEqual(incompatible.storedBefore);
      }
      const restricted = {
        selection: { ...options.selection, provider: "openai", model: "gpt-4o" },
        operatorDefault: { provider, model: options.selection.model },
      };
      const normal = await resolveTextSlashDirective("summarize this", restricted);
      expect(normal.result).toMatchObject({ kind: "continue", result: restricted.operatorDefault });
      const switched = await resolveTextSlashDirective(
        "/model @google:work summarize this",
        restricted,
      );
      expect.soft(switched.result).toMatchObject({
        kind: "continue",
        result: { ...restricted.operatorDefault, cleanedBody: "summarize this" },
      });
      expect.soft(switched.read()).toMatchObject({ authProfileOverride: "google:work" });
      expect(switched.read()?.modelOverride).toBeUndefined();
      expect(switched.read()?.providerOverride).toBeUndefined();
      const disallowed = {
        ...options,
        operatorDefault: restricted.operatorDefault,
        allowModels: [`${provider}/${options.selection.model}`],
        saved: {
          providerOverride: provider,
          modelOverride: "gemini-4-argon",
          modelOverrideSource: "user",
          authProfileOverride: "google:key",
          authProfileOverrideSource: "user",
        } satisfies Partial<SessionEntry>,
      };
      for (const selector of ["@google:missing", "@google:work", "current@google:missing -s"]) {
        const attempt = await resolveTextSlashDirective(`/model ${selector}`, disallowed);
        expect(attempt.result, selector).toMatchObject({ kind: "reply", reply: { isError: true } });
        expect(attempt.read(), selector).toEqual(attempt.storedBefore);
      }
    } finally {
      await retirePreparedModelRuntimeAgent({
        agentId: runtime.agentId,
        agentDirs: [runtime.agentDir],
      });
    }
  });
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

const codeTask = "Please inspect this code:\n```python\nif True:\n    print('a  b')\n```";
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
