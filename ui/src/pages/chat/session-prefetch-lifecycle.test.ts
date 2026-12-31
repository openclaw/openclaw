import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerChatPane } from "./chat-pane-elements.ts";
import {
  createSessionPrefetchFixture,
  prefetchHistoryRequest as historyRequest,
  advanceSessionPrefetch as advance,
  prefetchState,
  PREFETCH_TEST_NOW as NOW,
  prefetchSnapshotHost as snapshotHost,
  prefetchSessionRow as row,
  prefetchSessionKeyFromCall as sessionKeyFromCall,
} from "./session-prefetch.test-support.ts";
/* @vitest-environment jsdom */
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";

let fixture: ReturnType<typeof createSessionPrefetchFixture>;
let shell: HTMLElement;
let request: ReturnType<typeof historyRequest>;
let updatePrefetch: ReturnType<typeof createSessionPrefetchFixture>["updatePrefetch"];
beforeEach(() => {
  fixture = createSessionPrefetchFixture();
  ({ shell, updatePrefetch } = fixture);
  request = historyRequest();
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

it.each(["pointerover", "focusin"] as const)(
  "withdraws sidebar link intent when %s moves to a row action",
  async (eventType) => {
    const intended = "agent:main:recent";
    mountPane();
    const session = document.createElement("div");
    session.className = "sidebar-recent-session";
    session.dataset.sessionKey = intended;
    const link = document.createElement("a");
    const title = document.createElement("span");
    link.append(title);
    const pin = document.createElement("button");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    pin.append(icon);
    session.append(link, pin);
    shell.append(session);

    const visit = (target: Element) =>
      target.dispatchEvent(new Event(eventType, { bubbles: true }));
    const warm = vi.spyOn(fixture.store, "warm");
    visit(title);
    visit(eventType === "pointerover" ? icon : pin);
    await advance(75);
    expect(warm).not.toHaveBeenCalled();

    visit(title);
    await advance(75);
    expect(warm).toHaveBeenCalledExactlyOnceWith(
      resolveChatSnapshotKey(snapshotHost, { sessionKey: intended }),
    );
  },
);

it("refreshes after a detached host joins the shell", async () => {
  const recent = "agent:main:refresh-after-attachment";
  fixture.unmountPrefetch();
  fixture.host.remove();
  fixture.mountPrefetch();
  shell.append(fixture.host);
  updatePrefetch(prefetchState(request, [row(recent, NOW - 1)]));
  await advance();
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
  expect(request.mock.calls.map(sessionKeyFromCall)).toEqual([refreshed]);
});
