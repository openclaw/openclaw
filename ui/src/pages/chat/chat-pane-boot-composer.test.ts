/* @vitest-environment jsdom */

import { expect, it, onTestFinished } from "vitest";
import {
  adoptBootComposer as adoptBootTextarea,
  retireBootComposer,
} from "../../app/boot-composer.ts";
import { adoptBootComposer } from "./chat-pane-boot-composer.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";

it.each([
  { restored: "", text: "Ask @Alex", expected: "@Alex\nAsk @Alex" },
  { restored: "", text: "Fix", expected: "@Alex\nFix" },
  { restored: "@Alex", text: "@Alex and @Alex", expected: "@Alex and @Alex" },
])("keeps a saved mention when startup makes the draft $expected", (row) => {
  const textarea = document.createElement("textarea");
  textarea.id = "openclaw-boot-composer";
  textarea.setAttribute("data-restored-text", row.restored);
  textarea.value = row.text;
  document.documentElement.setAttribute("data-openclaw-boot-chat", "");
  document.body.append(textarea);
  adoptBootTextarea(true);
  onTestFinished(() => {
    retireBootComposer();
    document.documentElement.removeAttribute("data-openclaw-boot-chat");
  });
  const { state } = createTestChatPane();
  const mentions = [{ profileId: "alex", start: 0, end: 5 }];
  state.chatMessage = "@Alex";
  state.chatMentions = mentions;

  adoptBootComposer({
    ownsRouteComposer: true,
    state,
    presentationId: "boot-mention",
    awaitDomCommit: () => Promise.resolve(true),
  });

  expect(state.chatMessage).toBe(row.expected);
  expect(state.chatMentions).toEqual(mentions);
});
