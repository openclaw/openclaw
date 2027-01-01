import { expect, it } from "vitest";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  adminRequestClient,
  broadcast,
  callQuestionRpc,
  installQuestionTestHooks,
  manager,
  requestParams,
} from "./question.test-support.js";

installQuestionTestHooks();

it("delivers and settles an incognito question without requiring a disk database", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const sessionKey = "agent:main:dashboard:incognito-question";
    await replaceSessionEntry(
      { agentId: "main", sessionKey },
      { sessionId: "private-question", updatedAt: Date.now(), incognito: true },
    );
    const client = { ...adminRequestClient, internal: undefined };
    const delivered: string[] = [];
    broadcast.mockImplementation((event, _payload, options) => {
      if (options?.questionRecipient?.(client)) {
        delivered.push(event);
      }
    });
    const id = "private-choice";
    expect(
      (
        await callQuestionRpc("question.request", { ...requestParams, id, sessionKey }, { client })
      )[0],
    ).toBe(true);
    expect(delivered).toEqual(["question.requested"]);
    const waiting = manager.waitAnswer(id);
    const answers = { answers: { destination: ["Home"] } };
    expect((await callQuestionRpc("question.resolve", { id, answers }, { client }))[0]).toBe(true);
    await expect(waiting).resolves.toEqual({ status: "answered", answers });
    await manager.drain();
    expect(delivered).toEqual(["question.requested", "question.resolved"]);
  });
});
