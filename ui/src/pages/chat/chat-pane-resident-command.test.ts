/* @vitest-environment jsdom */

import { expect, it } from "vitest";
import {
  collectGarbageForTest,
  collectGarbageUntilCollected,
} from "../../test-helpers/garbage-collection.ts";
import { dispatchChatSlashCommand } from "./chat-commands.ts";
import "./chat-pane.tsx";
import { residentAt, isAlive } from "./chat-pane-resident.test-support.ts";
import { getChatSessionProjection } from "./history-merge.ts";

it("collects an evicted local command outcome while the same pane and newest output stay alive", async () => {
  const { pane, state } = await residentAt();
  const firstOutput = async () => {
    expect(await dispatchChatSlashCommand(state, "help", "")).toBe("completed");
    return {
      output: new WeakRef(state.chatMessages.at(-1) as object),
      control: new WeakRef({ unowned: true }),
    };
  };
  const references = await firstOutput();
  await collectGarbageForTest();
  expect(isAlive(references.control)).toBe(false);
  expect(isAlive(references.output)).toBe(true);

  for (let index = 0; index < 400; index++) {
    expect(await dispatchChatSlashCommand(state, "help", "")).toBe("completed");
  }
  expect(await collectGarbageUntilCollected([references.output, references.control])).toBe(true);
  expect(isAlive(references.output)).toBe(false);
  expect(state.chatMessages).toHaveLength(400);
  expect(state.chatMessages.at(-1)).toMatchObject({ role: "system", content: expect.any(String) });
  expect(
    getChatSessionProjection(state).entries.some(
      (entry) => entry.localOutput && entry.message === state.chatMessages.at(-1),
    ),
  ).toBe(true);
  expect(pane.state).toBe(state);
});
