import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { registerChatPane } from "./chat-pane-elements.ts";
import {
  createSessionPrefetchFixture,
  prefetchHistoryRequest as historyRequest,
  advanceSessionPrefetch as advance,
  prefetchState,
  PREFETCH_TEST_NOW as NOW,
  prefetchSessionRow as row,
  prefetchSessionKeyFromCall as sessionKeyFromCall,
} from "./session-prefetch.test-support.ts";
/* @vitest-environment jsdom */

let fixture: ReturnType<typeof createSessionPrefetchFixture>;
let shell: HTMLElement;
let request: ReturnType<typeof historyRequest>;
let requested: Promise<void>;
let updatePrefetch: ReturnType<typeof createSessionPrefetchFixture>["updatePrefetch"];
beforeEach(() => {
  fixture = createSessionPrefetchFixture();
  ({ shell, updatePrefetch } = fixture);
  const started = createDeferred();
  requested = started.promise;
  request = historyRequest(() => started.resolve());
});
afterEach(async () => fixture.dispose());

function mountPane(
  parent: Element = shell,
  sessionKey = "agent:main:main",
  transcriptLoading = false,
) {
  const pane = Object.assign(document.createElement("openclaw-chat-pane"), {
    sessionKey,
    transcriptLoading,
  });
  onTestFinished(registerChatPane(pane));
  parent.append(pane);
  if (parent === shell) {
    updatePrefetch(
      prefetchState(request, [row(sessionKey, NOW), row("agent:main:recent", NOW - 1)]),
    );
  }
  return pane;
}

it("refreshes after a detached host joins the shell", async () => {
  const recent = "agent:main:refresh-after-attachment";
  fixture.unmountPrefetch();
  fixture.host.remove();
  fixture.mountPrefetch();
  shell.append(fixture.host);
  updatePrefetch(prefetchState(request, [row(recent, NOW - 1)]));
  await advance();
  await requested;
  expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([recent]);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["chat.history"]);
});

it("excludes the Home pane beside the page without borrowing another app's panes", async () => {
  mountPane();
  const otherShell = document.createElement("openclaw-app-shell");
  mountPane(otherShell, "agent:main:recent", true);
  document.body.append(otherShell);
  onTestFinished(() => otherShell.remove());
  await advance();
  await requested;
  expect(request.mock.calls.map(sessionKeyFromCall)).toEqual(["agent:main:recent"]);
});

it.each([
  ["commit", "agent:main:recent"],
  ["remove", "agent:main:main"],
])("waits for the sibling Home transcript and resumes on %s", async (completion, refreshed) => {
  const home = mountPane();
  home.transcriptLoading = true;
  home.dispatchEvent(new Event("openclaw-chat-transcript-loading-changed", { bubbles: true }));
  await advance();
  expect(request).not.toHaveBeenCalled();
  if (completion === "commit") {
    home.transcriptLoading = false;
    home.dispatchEvent(new Event("openclaw-chat-transcript-loading-changed", { bubbles: true }));
  } else {
    home.remove();
    shell.dispatchEvent(new Event("openclaw-chat-pane-lifecycle-changed"));
  }
  await advance();
  await requested;
  expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([refreshed]);
});
