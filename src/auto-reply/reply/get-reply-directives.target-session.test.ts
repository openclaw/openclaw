import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { SessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import * as systemEvents from "../../infra/system-events.js";
import {
  MODEL_SELECTION_LOCKED_MESSAGE,
  ModelSelectionLockedError,
} from "../../sessions/model-overrides.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import type { FinalizedTemplateContext as TemplateContext } from "../templating.js";
import * as directiveOverrides from "./get-reply-directives-apply.js";
import { routeReplyDirectivesForTest } from "./get-reply-directives-routing.test-support.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import {
  expectContinueResult,
  makeSessionEntry,
  mockCallInput,
  replyDirectiveParams,
} from "./get-reply-directives.target-session.test-helpers.js";
import { withFastReplyConfig } from "./get-reply-fast-path.test-support.js";
import * as groups from "./groups.js";
import * as modelSelection from "./model-selection.js";
import { createModelSelectionStateFixture } from "./model-selection.test-support.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import * as sessionPersistence from "./session-entry-persistence.js";
import { buildTestCtx } from "./test-ctx.js";

// mock-isolation: Supply synthetic directive facts while keeping the application predicates real.
vi.mock("./directive-handling.parse.js", async (importOriginal) => {
  const { parseInlineDirectivesForTargetSessionTest } =
    await import("./get-reply-directives.target-session.test-helpers.js");
  return {
    ...(await importOriginal<typeof import("./directive-handling.parse.js")>()),
    parseInlineSessionDirectives: parseInlineDirectivesForTargetSessionTest,
  };
});

async function resolveHelloWithModelDefaults(params: {
  body?: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  agentCfg?: { reasoningDefault?: "off" | "on" | "stream" };
  commandAuthorized?: boolean;
  ctx?: Parameters<typeof buildTestCtx>[0];
  sessionCtx?: Partial<TemplateContext>;
  opts?: Parameters<typeof resolveReplyDirectives>[0]["opts"];
  modelError?: unknown;
}) {
  const body = params.body ?? "hello";
  const ctx = buildTestCtx({
    Body: body,
    CommandBody: body,
    CommandAuthorized: params.commandAuthorized ?? false,
    ...params.ctx,
  });
  const input = replyDirectiveParams({
    ctx,
    cfg: withFastReplyConfig({ commands: { text: true } }),
    sessionCtx: { ...ctx, ...params.sessionCtx },
    sessionEntry: params.sessionEntry ?? makeSessionEntry(),
    sessionStore: params.sessionStore ?? {},
    agentCfg: params.agentCfg ?? {},
    commandAuthorized: ctx.CommandAuthorized,
    triggerBodyNormalized: ctx.commandText,
    opts: params.opts,
  });
  const resolveDefaultReasoningLevel = vi.fn(async () => "on" as const);
  const selectModel = vi.spyOn(modelSelection, "createModelSelectionState");
  if (params.modelError) {
    selectModel.mockRejectedValueOnce(params.modelError);
  } else {
    selectModel.mockResolvedValueOnce({
      ...createModelSelectionStateFixture(input),
      resolveDefaultReasoningLevel,
    });
  }
  const result = await resolveReplyDirectives(input);
  return { result, resolveDefaultReasoningLevel, typing: input.typing, selectModel };
}

describe("resolveReplyDirectives", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes persisted session identity into system-event group activation resolution", async () => {
    const requireMention = vi.spyOn(groups, "resolveGroupRequireMention").mockResolvedValue(false);
    const wrapperSessionEntry = makeSessionEntry({ sessionId: "wrapper-session" });
    const targetSessionEntry = makeSessionEntry({
      sessionId: "target-session",
      chatType: "channel",
      groupId: "C123",
      delivery: normalizeSessionDeliveryState({ context: { channel: "slack", to: "C123" } }),
    });

    await resolveHelloWithModelDefaults({
      sessionEntry: wrapperSessionEntry,
      sessionStore: { "agent:main:whatsapp:+2000": targetSessionEntry },
      ctx: { InternalTurnSource: "heartbeat" },
      sessionCtx: { InternalTurnSource: "heartbeat", Provider: undefined },
    });

    expect(mockCallInput(requireMention).group).toMatchObject({
      channel: "slack",
      groupId: "C123",
    });
  });

  it.each([
    new SessionWorkStartInvalidatedError(
      'Session "agent:main:whatsapp:+2000" changed while starting work. Retry.',
    ),
    new ModelSelectionLockedError(),
  ])("returns a terminal reply for %s", async (error) => {
    const text =
      error instanceof ModelSelectionLockedError ? MODEL_SELECTION_LOCKED_MESSAGE : error.message;
    const apply = vi.spyOn(directiveOverrides, "applyInlineDirectiveOverrides");
    const { result, typing } = await resolveHelloWithModelDefaults({ modelError: error });
    expect(result).toEqual({
      kind: "reply",
      reply: { text, isError: true },
    });
    expect(typing.cleanup).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("preserves combined directive rejection delivery and its invocation rejection fact", async () => {
    const reply = { text: 'Model "openai/REJECTED_PRIVATE_TOKEN" is not allowed.', isError: true };
    const runState: ReplyOperationRunState = {};
    vi.spyOn(directiveOverrides, "applyInlineDirectiveOverrides").mockResolvedValueOnce({
      kind: "reply",
      reply: { ...reply },
      preRunRejection: "session-directive-rejected",
    });

    const { result } = await resolveHelloWithModelDefaults({
      body: "/model openai/REJECTED_PRIVATE_TOKEN\n/think high",
      commandAuthorized: true,
      opts: { [REPLY_OPERATION_RUN_STATE]: runState },
    });

    expect(result).toEqual({ kind: "reply", reply });
    expect(runState.preRunRejection).toBe("session-directive-rejected");
    if (result.kind !== "reply" || !result.reply || Array.isArray(result.reply)) {
      throw new Error("expected a single directive reply");
    }
    expect(getReplyPayloadMetadata(result.reply)?.deliverDespiteSourceReplySuppression).toBe(true);
  });

  it("preserves explicitly suppressed command-shaped text for the model", async () => {
    const body = "/model openai/gpt-5.5";
    const apply = vi.spyOn(directiveOverrides, "applyInlineDirectiveOverrides");

    const { result, selectModel } = await resolveHelloWithModelDefaults({
      body,
      commandAuthorized: true,
      ctx: {
        CommandInterpretationSuppressed: true,
        CommandTurn: {
          kind: "normal",
          source: "message",
          authorized: false,
          body,
        },
      },
    });

    await expectContinueResult(result, { cleanedBody: body });
    expect(mockCallInput(selectModel).hasModelDirective).toBe(false);
    expect(mockCallInput(apply).directives).toMatchObject({
      hasModelDirective: false,
    });
  });

  it.each([
    ["no longer allowed", "gpt-4o-mini", "gpt-4o-mini"],
    ["the default outside the allow list", "gpt-4o", "gpt-4o"],
  ])(
    "refreshes progress like an ordinary message when the saved model is %s",
    async (_name, defaultModel, expected) => {
      const persist = vi.spyOn(sessionPersistence, "persistReplySessionEntry");
      const enqueue = vi.spyOn(systemEvents, "enqueueSystemEvent");
      const select = async (refresh: boolean) => {
        const ctx = buildTestCtx({
          Body: "hello",
          CommandBody: "hello",
          ...(refresh && {
            InputProvenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
          }),
        });
        const sessionKey = "agent:main:whatsapp:+2000";
        const entry = makeSessionEntry({
          providerOverride: "openai",
          modelOverride: "gpt-4o",
          modelOverrideSource: "user",
        });
        const saved = structuredClone(entry);
        const agentCfg = {
          model: `openai/${defaultModel}`,
          modelPolicy: { allow: ["openai/gpt-4o-mini"] },
        };
        const result = await resolveReplyDirectives(
          replyDirectiveParams({
            ctx,
            cfg: withFastReplyConfig({ agents: { defaults: agentCfg } }),
            agentCfg,
            sessionCtx: ctx,
            sessionEntry: entry,
            sessionStore: { [sessionKey]: entry },
            sessionKey,
            defaultModel,
            primaryProvider: "openai",
            primaryModel: defaultModel,
            model: "gpt-4o",
            preparedModelCatalog: { entries: [], routeVariants: [] },
            ...(refresh ? {} : { storePath: undefined }),
          }),
        );
        await expectContinueResult(result, { provider: "openai", model: expected });
        return { entry, saved };
      };
      const { entry, saved } = await select(true);
      expect(entry).toEqual(saved);
      expect(persist).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      await select(false);
    },
  );

  const storedReasoning = () => makeSessionEntry({ reasoningLevel: "stream" });
  it.each<[string, () => Parameters<typeof resolveHelloWithModelDefaults>[0], string]>([
    ["untrusted inline directive", () => ({ body: "/reasoning stream" }), "off"],
    ["untrusted stored level", () => ({ sessionEntry: storedReasoning() }), "off"],
    [
      "authorized stored level",
      () => ({ sessionEntry: storedReasoning(), commandAuthorized: true }),
      "stream",
    ],
    [
      "operator default",
      () => ({
        agentCfg: { reasoningDefault: "stream" },
        ctx: { GatewayClientScopes: ["operator.admin"] },
      }),
      "stream",
    ],
  ])("resolves reasoning for %s", async (_name, setup, expected) => {
    const params = setup();
    const { result, resolveDefaultReasoningLevel } = await resolveHelloWithModelDefaults(params);
    await expectContinueResult(result, { resolvedReasoningLevel: expected });
    expect(resolveDefaultReasoningLevel).not.toHaveBeenCalled();
  });

  it.each([
    ["this agent's default over the global default", "main", undefined, "full"],
    ["the global default when only another agent overrides it", "ops", undefined, "on"],
    ["a session override over this agent's default", "main", "off", "off"],
  ] as const)("resolves verbose to %s", async (_name, entryId, sessionVerbose, expected) => {
    const result = await routeReplyDirectivesForTest(
      buildTestCtx({ Body: "hello", CommandBody: "hello" }),
      {
        cfg: {
          agents: {
            defaults: { verboseDefault: "on" },
            entries: { [entryId]: { verboseDefault: "full" } },
          },
        },
        sessionEntry: makeSessionEntry(sessionVerbose ? { verboseLevel: sessionVerbose } : {}),
      },
    );
    expect(result.resolvedVerboseLevel).toBe(expected);
  });
});
