import { expect, it } from "vitest";
import { prepareReplyRunContext } from "./get-reply-run-context.js";
import { baseParams, createPreparedReplyTurn } from "./get-reply-run.test-support.js";

it.each([true, false])(
  "keeps side chat guidance in turn context only (new=%s)",
  async (isNewSession) => {
    const forkSource = { sessionKey: "agent:main:dashboard:release", sessionId: "parent" };
    const question = "What is the next step?";
    const prepare = async (sideChat: boolean) => {
      const result = await prepareReplyRunContext(
        baseParams({
          ...createPreparedReplyTurn(question, { Provider: "webchat", ChatType: "direct" }),
          isNewSession,
          sessionEntry: {
            sessionId: "child",
            updatedAt: 1,
            forkSource,
            ...(sideChat ? { createdSurface: "side-chat" as const } : {}),
          },
        }),
      );
      if (result.kind !== "ready") {
        throw new Error("Expected a prepared fork turn");
      }
      return result;
    };
    const normal = await prepare(false);
    const side = await prepare(true);
    expect(side.extraSystemPromptTurnContext?.text).toContain(forkSource.sessionKey);
    expect(side.extraSystemPromptTurnContext?.text).toContain("background, not an assignment");
    expect(normal.extraSystemPromptParts.join("\n")).not.toContain("## Side chat");
    expect(side.extraSystemPromptStatic).toBe(normal.extraSystemPromptStatic);
    expect(side.buildPromptBodies({}).transcriptBody).toBe(question);
  },
);
