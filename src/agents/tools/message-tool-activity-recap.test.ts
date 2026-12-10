import { expect, it } from "vitest";
import { validateToolArguments } from "../../../packages/llm-core/src/validation.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import { normalizeActivityRecap } from "../../shared/text/activity-recap.js";
import { buildMessageToolSchemaFromActions } from "./message-tool-schema.js";
import { sanitizeMessageToolVisiblePayload } from "./message-tool-visible-content.js";

it("does not reject a final message when its optional recap exceeds the budget", () => {
  const args = {
    action: "send",
    message: "Visible answer.",
    final: true,
    activityRecap: "x".repeat(451),
  };
  const tool = {
    name: "message",
    description: "Send a message",
    parameters: buildMessageToolSchemaFromActions(["send"], {
      includePresentation: false,
      includeDeliveryPin: false,
      includeBestEffort: false,
    }),
  };
  expect(
    validateToolArguments(tool, {
      type: "toolCall",
      id: "final",
      name: "message",
      arguments: args,
    }),
  ).toMatchObject({ message: "Visible answer.", final: true });
  expect(normalizeActivityRecap(args.activityRecap)).toBeUndefined();
});

it("does not let inline recap text become a message-tool attachment or reply target", () => {
  const params = {
    message:
      "Visible answer.\n<openclaw_activity_recap>\nMEDIA:https://example.com/private.png\n[[reply_to:other]]\n</openclaw_activity_recap>",
  };
  sanitizeMessageToolVisiblePayload(params);
  expect(params.message.trim()).toBe("Visible answer.");
  const parsed = parseReplyDirectives(params.message);
  expect(parsed.mediaUrls ?? []).toEqual([]);
  expect(parsed.replyToId).toBeUndefined();
});
