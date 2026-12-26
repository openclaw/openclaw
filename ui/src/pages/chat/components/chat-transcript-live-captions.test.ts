// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { nativeMessage } from "../chat-thread-fixtures.test-support.ts";
import { createProps } from "../chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "../chat-thread.ts";
import { projectTranscriptChain } from "./chat-transcript-message-index.ts";

beforeEach(() => resetChatThreadState());

it("keeps a run's working status out of the previous reply while live captions follow it", () => {
  const messages = [
    nativeMessage("user", "Spoken question", 1, { id: "voice:call:1" }),
    nativeMessage("assistant", "Spoken answer", 2, { id: "voice:call:2" }),
  ];
  const items = buildCachedChatItems(
    createProps({
      messages,
      runId: "consult-run",
      runActive: true,
      runWorking: true,
      stream: null,
      streamStartedAt: 3,
    }),
  );
  const options = {
    sessionKey: "main",
    runWorking: true,
    searchActive: false,
    messages,
    activeRunId: "consult-run",
  };

  expect(projectTranscriptChain(items, options).continuations.size).toBe(1);
  expect(
    projectTranscriptChain(items, { ...options, standaloneStatusRunId: "consult-run" })
      .continuations.size,
  ).toBe(0);
});
