// Covers user-facing target error messages and hint formatting.
import { describe, expect, it } from "vitest";
import {
  ambiguousTargetError,
  isReservedTargetLiteralError,
  missingMessageActionTargetError,
  missingTargetError,
  reservedTargetLiteralError,
  unknownTargetError,
} from "./target-errors.js";

describe("target error helpers", () => {
  it("distinguishes a separate send from returning the answer as text", () => {
    expect(
      missingMessageActionTargetError("send", { hasCurrentSourceConversation: false }).message,
    ).toBe(
      "Action send requires a target. If you need to send a separate message, specify its `target`. If you only need to answer, use your final response.",
    );
    expect(missingMessageActionTargetError("send").message).toBe("Action send requires a target.");
    expect(
      missingMessageActionTargetError("read", { hasCurrentSourceConversation: false }).message,
    ).toBe("Action read requires a target.");
  });
  it.each([
    {
      actual: missingTargetError("Slack").message,
      expected: "Delivering to Slack requires target",
    },
    {
      actual: missingTargetError("Slack", "   ").message,
      expected: "Delivering to Slack requires target",
    },
    {
      actual: ambiguousTargetError("Discord", "general", "   ").message,
      expected: 'Ambiguous target "general" for Discord. Provide a unique name or an explicit id.',
    },
    {
      actual: unknownTargetError("Discord", "general", "   ").message,
      expected: 'Unknown target "general" for Discord.',
    },
    {
      actual: ambiguousTargetError("Discord", "general", "Use channel:123").message,
      expected:
        'Ambiguous target "general" for Discord. Provide a unique name or an explicit id. Hint: Use channel:123',
    },
    {
      actual: missingTargetError("Slack", "  Use channel:C123  ").message,
      expected: "Delivering to Slack requires target Use channel:C123",
    },
    {
      actual: unknownTargetError("Discord", "general", "  Use channel:123  ").message,
      expected: 'Unknown target "general" for Discord. Hint: Use channel:123',
    },
  ])("formats target error helper output for %j", ({ actual, expected }) => {
    expect(actual).toBe(expected);
  });

  it("identifies reserved target literal errors", () => {
    expect(isReservedTargetLiteralError(reservedTargetLiteralError("Telegram", "current"))).toBe(
      true,
    );
    expect(isReservedTargetLiteralError(new Error('Unknown target "current" for Telegram.'))).toBe(
      false,
    );
  });
});
