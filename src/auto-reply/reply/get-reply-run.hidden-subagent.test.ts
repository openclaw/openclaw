import { describe, expect, it, vi } from "vitest";
import { prepareReplyRunContext } from "./get-reply-run-context.js";
import { baseParams, createPreparedReplyTurn } from "./get-reply-run.test-support.js";

// mock-isolation: the helper's bindings come from the case, not from the shared binding store.
const bindings = vi.hoisted(() => ({ active: false }));
vi.mock("../../infra/outbound/session-binding-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/outbound/session-binding-service.js")>()),
  listSessionBindingsBySessionAsync: async (targetSessionKey: string) =>
    bindings.active
      ? [
          {
            bindingId: "telegram:thread",
            targetSessionKey,
            targetKind: "subagent",
            conversation: { channel: "telegram", accountId: "default", conversationId: "42" },
            status: "active",
            boundAt: 1,
          },
        ]
      : [],
}));

const sessionKey = "agent:main:subagent:helper";

describe("subagent exec wake prompt", () => {
  it.each([
    ["a hidden subagent", "direct", false],
    ["a hidden subagent", "group", false],
    ["a thread-bound subagent", "direct", true],
    ["a thread-bound subagent", "group", true],
  ] as const)(
    "describes the chat to %s in a %s chat only when it is in that chat",
    async (_l, ChatType, bound) => {
      // A hidden child replies to its requester; chat context on this turn alone rewrote its CLI prompt.
      bindings.active = bound;
      const prepared = await prepareReplyRunContext(
        baseParams({
          sessionKey,
          opts: { internalEventExecution: { onStarted: () => {}, onTerminal: () => {} } },
          ...createPreparedReplyTurn(
            "[OpenClaw exec completion] done",
            {
              InternalTurnSource: "event",
              Provider: "telegram",
              ChatType,
              GroupSystemPrompt: "Group rules.",
              OriginatingChannel: "telegram",
              OriginatingTo: "telegram:42",
              SessionKey: sessionKey,
            },
            {},
            { InputProvenance: { kind: "internal_system", sourceTool: "exec-event" } },
          ),
        }),
      );
      if (prepared.kind !== "ready") {
        throw new Error("exec wake was discarded");
      }
      if (bound) {
        expect(prepared.extraSystemPromptTurnContext?.text).toContain("Telegram");
        expect(prepared.extraSystemPromptStatic).toContain("Group rules.");
      } else {
        expect(prepared.extraSystemPromptTurnContext).toBeUndefined();
        expect(prepared.extraSystemPromptParts).toEqual([]);
        expect(prepared.shouldInjectGroupIntro).toBe(false);
      }
      expect(prepared.silentReplyPromptMode).toBe("none");
    },
  );
});
