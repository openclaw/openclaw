import { describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type { QuestionRecord } from "../../packages/gateway-protocol/src/schema/questions.js";
import { questionForClient } from "./question-client-presentation.js";

function recordWithExistingHosts(): QuestionRecord {
  return {
    id: "q-1",
    questions: [
      {
        questionId: "secret",
        header: "API key",
        question: "Provide the secret",
        options: [],
        secretStoreExisting: {
          updatedAtMs: 1_000,
          allowedHosts: ["old.example.com"],
        },
      },
    ],
  } as unknown as QuestionRecord;
}

describe("questionForClient secret store existing hosts", () => {
  it("strips allowedHosts for clients without the supporting cap", () => {
    const projected = questionForClient(recordWithExistingHosts(), []);
    expect(projected.questions[0]?.secretStoreExisting).toEqual({ updatedAtMs: 1_000 });
  });

  it("retains allowedHosts for clients with the supporting cap", () => {
    const projected = questionForClient(recordWithExistingHosts(), [
      GATEWAY_CLIENT_CAPS.QUESTION_SECRET_STORE_EXISTING_HOSTS,
    ]);
    expect(projected.questions[0]?.secretStoreExisting).toEqual({
      updatedAtMs: 1_000,
      allowedHosts: ["old.example.com"],
    });
  });
});
