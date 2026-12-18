/* @vitest-environment jsdom */

import { expect, it } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { renderChatComposerNotices, renderChatTopbarNotices } from "./chat-view-notices.tsx";

it("renders topbar and composer error notices synchronously without a lazy chunk fetch", () => {
  const topbarError = "Could not load the full prompt while the Gateway is offline.";
  const topbar = mountSolid(() => renderChatTopbarNotices({ error: topbarError }));
  expect(topbar.container.querySelector(".chat-error .app-toast__message")?.textContent).toBe(
    topbarError,
  );

  const runErrorSummary = "Gateway connection lost while sending.";
  const composer = mountSolid(() =>
    renderChatComposerNotices({
      messages: [],
      runError: { summary: runErrorSummary },
    }),
  );
  expect(composer.container.querySelector(".app-toast__message")?.textContent).toBe(
    runErrorSummary,
  );
});
