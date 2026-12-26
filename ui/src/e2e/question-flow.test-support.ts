import type { Question } from "@openclaw/gateway-protocol";
import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";

export const mainSessionKey = "agent:main:main";
export const questionSessionKey = "agent:main:question-proof";

export function questionRecord(id: string, question: Partial<Question> | Question[] = {}) {
  const createdAtMs = Date.now();
  return {
    id,
    questions: Array.isArray(question)
      ? question
      : [
          {
            questionId: "deploy_target",
            header: "Deploy",
            question: "Where should I deploy?",
            options: [{ label: "Staging" }, { label: "Production" }],
            ...question,
          },
        ],
    agentId: "main",
    sessionKey: questionSessionKey,
    createdAtMs,
    expiresAtMs: createdAtMs + 15 * 60_000,
    status: "pending" as const,
  };
}

export async function expectResolution(gateway: MockGatewayControls, params: unknown, after = 0) {
  expect((await gateway.waitForRequest("question.resolve", { after })).params).toEqual(params);
}

export const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
export function panelFor(page: Page, prompt: string) {
  return page.locator("openclaw-chat-question-panel").filter({ hasText: prompt });
}

export async function showQuestion(
  page: Page,
  gateway: MockGatewayControls,
  request: ReturnType<typeof questionRecord> & { runId?: string },
) {
  await gateway.emitGatewayEvent("question.requested", request);
  const panel = panelFor(page, request.questions[0]!.question);
  await panel.waitFor();
  return panel;
}
