import type { Model } from "@openclaw/ai/types";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it } from "vitest";
import { buildGoogleInteractionsParams } from "../../packages/ai/src/providers/google-interactions-request.js";
import { createAssistantOutput } from "../../packages/ai/src/transports/assistant-output.js";
import {
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
  projectSystemUpdateMessage,
} from "./embedded-agent-runner/run/runtime-context-prompt.js";
import type { AgentMessage } from "./runtime/index.js";
import { convertToLlm } from "./sessions/messages.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

describe("Google Interactions request-only eligibility", () => {
  it.each(["error", "aborted"] as const)(
    "keeps same-user retry wire bytes identical for %s assistant metadata",
    (stopReason) => {
      const model: Model<"google-interactions"> = makeProviderModelFixture({
        id: "gemini-4-neon",
        api: "google-interactions",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      });
      const history: AgentMessage[] = [
        { role: "user", content: "Earlier question.", timestamp: 1000 },
        {
          ...createAssistantOutput(model),
          content: [{ type: "text", text: "Earlier answer." }],
          timestamp: 2000,
        },
      ];
      const currentUser: AgentMessage = {
        role: "user",
        content: "Current question.",
        timestamp: 4000,
      };
      const currentContext = expectDefined(
        buildRuntimeContextCustomMessage("Current runtime context."),
        "context",
      );
      // Dispatched fallbacks append context without duplicating the committed user.
      const fallbackContext = expectDefined(
        projectSystemUpdateMessage(
          buildSystemUpdateMessage("Current runtime context.", "runtime-context", true, "append"),
          false,
        ),
        "fallback context",
      );
      const empty = {
        ...createAssistantOutput(model),
        content: [],
        timestamp: 5000,
      };
      const serialize = (messages: AgentMessage[], supportsSystemInput = false) =>
        buildGoogleInteractionsParams(
          model,
          { systemPrompt: "Stable instructions.", messages: convertToLlm(messages) },
          { maxTokens: 128, temperature: 0, supportsSystemInput },
        );
      const positive = serialize([...history, currentUser, currentContext]);
      const emptySuccessful = serialize([...history, currentUser, empty, fallbackContext]);
      const emptyUnsuccessful = serialize([
        ...history,
        currentUser,
        { ...empty, stopReason },
        fallbackContext,
      ]);

      expect(JSON.stringify(emptySuccessful)).toBe(JSON.stringify(positive));
      expect(JSON.stringify(emptyUnsuccessful)).toBe(JSON.stringify(positive));
      expect(positive.input.slice(-3).map((step) => step.type)).toEqual([
        "model_output",
        "user_input",
        "user_input",
      ]);
      const nativePositive = serialize([...history, currentUser, currentContext], true);
      expect(
        JSON.stringify(serialize([...history, currentUser, empty, fallbackContext], true)),
      ).toBe(JSON.stringify(nativePositive));
      expect(
        JSON.stringify(
          serialize([...history, currentUser, { ...empty, stopReason }, fallbackContext], true),
        ),
      ).toBe(JSON.stringify(nativePositive));
      expect(nativePositive.input.slice(-3).map((step) => step.type)).toEqual([
        "model_output",
        "system_input",
        "user_input",
      ]);
    },
  );
});
