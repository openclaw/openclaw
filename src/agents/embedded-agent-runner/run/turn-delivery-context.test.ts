import { expect, it } from "vitest";
import { buildTurnDeliveryContextFragments } from "./turn-delivery-context.js";

const withMessageTool = { messageToolAvailable: true };

it.each([false, true])(
  "describes automatic source delivery only for ordinary turns (private=%s)",
  (privateCompletion) => {
    const fragments = buildTurnDeliveryContextFragments({
      ...withMessageTool,
      config: { messages: { visibleReplies: "message_tool" } },
      sourceReplyDeliveryMode: "automatic",
      privateCompletion,
    });
    const guidance = fragments.map((fragment) => fragment.text).join("\n");
    const automaticDelivery = "This turn's final text goes to the current source automatically.";
    if (privateCompletion) {
      expect(guidance).not.toContain(automaticDelivery);
    } else {
      expect(guidance).toContain(automaticDelivery);
    }
  },
);

it("keeps visible reply guidance for a private follow-up in an automatic session", () => {
  const fragments = buildTurnDeliveryContextFragments({
    ...withMessageTool,
    sourceReplyDeliveryMode: "message_tool_only",
    privateCompletion: true,
  });
  const guidance = fragments.map((fragment) => fragment.text).join("\n");
  expect(guidance).toContain("MUST use `message(action=send)`");
});
