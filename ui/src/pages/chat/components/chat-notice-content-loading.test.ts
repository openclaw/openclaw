/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { nativeMessage } from "../chat-thread-fixtures.test-support.ts";
import { createTestTranscript } from "../chat-view.test-helpers.ts";
import { render, renderChatThread } from "../test-helpers/chat-transcript-native.tsx";
import { transcriptContainer } from "./chat-transcript-fixture.test-support.tsx";
import { requireElement, threadProps, useTranscriptDom } from "./chat-transcript.test-support.ts";

const LOAD_LIMIT = 20;
const notice = vi.hoisted(() => ({ loads: 0, available: false }));
const content = await vi.importActual("../chat-notice-content.tsx");
vi.mock("../chat-notice-content.tsx", () => {
  notice.loads += 1;
  if (!notice.available && notice.loads < LOAD_LIMIT) {
    throw new Error("Notice content could not load");
  }
  return content;
});

useTranscriptDom();

it("offers a retry when notice content fails to load, then shows the conversation", async () => {
  const transcript = createTestTranscript();
  onTestFinished(() => transcript.dispose());
  const container = transcriptContainer();
  const props = threadProps("notice-loading", "agent:main:main", [
    nativeMessage("user", "Please check the report", 1_000, { id: "p1" }),
    nativeMessage(
      "user",
      "[System] Scheduled report",
      2_000,
      { id: "p2" },
      { provenance: { kind: "internal_system", sourceTool: "cron" } },
    ),
    nativeMessage("assistant", "The report is ready", 3_000, { id: "a3" }),
  ]);
  render(renderChatThread(props, transcript), container);
  transcript.start();
  transcript.update();

  const alert = await waitForSolid(() => requireElement(container, '[role="alert"]'));
  expect(alert.textContent).toContain("could not load");
  expect(notice.loads).toBeLessThan(LOAD_LIMIT);
  expect(transcript.isPositionSettled).toBe(false);

  notice.available = true;
  requireElement(container, ".lazy-view-error__action").click();
  await waitForSolid(() => expect(transcript.isPositionSettled).toBe(true));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain("The report is ready");
  expect(container.textContent).toContain("Scheduled report");
});
