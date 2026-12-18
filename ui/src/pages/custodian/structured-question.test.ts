// @vitest-environment node
import type { SystemAgentChatQuestion } from "@openclaw/gateway-protocol";
import { describe, expect, it } from "vitest";
import { parseCustodianQuestion } from "./structured-question.ts";

describe("custodian typed question", () => {
  it("accepts a valid typed question and keeps replies and recommendations", () => {
    const question: SystemAgentChatQuestion = {
      id: " onboarding-next-step ",
      header: " Next step ",
      question: " What would you like to do first? ",
      options: [
        { label: " Talk to my agent ", reply: " talk to agent ", recommended: true },
        { label: " Connect WhatsApp ", reply: " connect whatsapp ", description: " Chat there. " },
      ],
      isOther: true,
      skipAction: "exit",
    };
    expect(parseCustodianQuestion(question)).toEqual({
      id: "onboarding-next-step",
      header: "Next step",
      question: "What would you like to do first?",
      options: [
        { label: "Talk to my agent", reply: "talk to agent", recommended: true },
        { label: "Connect WhatsApp", reply: "connect whatsapp", description: "Chat there." },
      ],
      isOther: true,
      skipAction: "exit",
    });
  });

  it("accepts wizard-style questions without any recommendation", () => {
    const parsed = parseCustodianQuestion({
      id: "channel",
      header: "Channel",
      question: "Which channel?",
      options: [{ label: "WhatsApp" }, { label: "Telegram" }],
    });
    expect(parsed?.options).toHaveLength(2);
    expect(parsed?.isOther).toBe(false);
  });

  it("preserves a complete literal operation and ordinary consent replies", () => {
    const text = `Apply this operation: set config messages.responsePrefix to ${"A".repeat(17_000)}<details>TAIL?`;
    const question: SystemAgentChatQuestion = {
      id: "operation-approval",
      header: "Apply change",
      question: text,
      options: [
        { label: "Yes", reply: "yes" },
        { label: "No", reply: "no" },
      ],
      isOther: true,
    };
    expect(parseCustodianQuestion(question)).toEqual(question);
  });

  it("omits absent questions and display text that is empty after trimming", () => {
    expect(parseCustodianQuestion(undefined)).toBeNull();
    expect(
      parseCustodianQuestion({
        id: "blank-label",
        header: "H",
        question: "Q",
        options: [{ label: "A" }, { label: "   " }],
      }),
    ).toBeNull();
  });
});
