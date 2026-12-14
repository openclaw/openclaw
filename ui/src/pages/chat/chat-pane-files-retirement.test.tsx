/* @vitest-environment jsdom */

import { createSessionProjection } from "@openclaw/gateway-client/browser";
import { Show, createComponent, createSignal, flush, merge } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectGarbageForTest,
  collectGarbageUntilCollected,
} from "../../test-helpers/garbage-collection.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { publishResidentChatMessages } from "./chat-history-window.ts";
import { PaneAttachmentCatalog } from "./chat-pane-attachment-catalog.ts";
import { WorkspacePanel } from "./chat-pane-files-panel.tsx";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import { getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { openSlot } from "./sidebar-layout.ts";

// Keep the real Files owner/catalog; the view stops observing
// the workspace memo when hidden, as a retained panel's inactive subtree can.
vi.mock("./components/chat-files-panel.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./components/chat-files-panel.tsx")>()),
  ChatFilesPanel: (props: {
    browserPresented: () => boolean;
    workspace?: { transcriptAttachments?: { entries: { label: string }[] } };
  }) => (
    <Show when={props.browserPresented()}>
      <span>
        {props.workspace?.transcriptAttachments?.entries.map((entry) => entry.label).join(",")}
      </span>
    </Show>
  ),
}));

afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
});

it.each(["hidden eviction", "closed panel", "session replacement"] as const)(
  "releases Files message sources after %s without reopening the panel",
  async (boundary) => {
    const dispose = vi.spyOn(PaneAttachmentCatalog.prototype, "dispose");
    const { pane, state } = createMountedPanes([]);
    getPaneTestRuntime(pane).viewport = { mergedChrome: false };
    pane.presented = true;
    pane.active = true;
    state.currentSessionId = "files-session";
    state.sidebarLayout = openSlot({ columns: [] }, "workspace");
    const retained = (() => {
      const message = {
        role: "user",
        content: "Attachment source body",
        __openclaw: {
          id: "attachment-message",
          seq: 1,
          media: [{ url: "media://inbound/report.pdf", kind: "document", fileName: "report.pdf" }],
        },
      };
      state.chatMessages = [message];
      return new WeakRef(message);
    })();
    const readData = () =>
      pane.render().layout!.region.panelDefinitions.find((entry) => entry.slot === "workspace")!
        .view!;
    const [data, setData] = createSignal(readData());
    const first = mountSolid(() => createComponent(WorkspacePanel, merge(data)));
    await waitForSolid(() => expect(first.container.textContent).toContain("report.pdf"));

    // A second mounted consumer remains valid when an older owner's cleanup runs.
    const second = mountSolid(() => createComponent(WorkspacePanel, merge(data)));
    await waitForSolid(() => expect(second.container.textContent).toContain("report.pdf"));
    first.unmount();
    state.sidebarLayout = openSlot(state.sidebarLayout, "detail");
    setData(readData());
    flush();
    expect(second.container.textContent).not.toContain("report.pdf");
    const control = new WeakRef({ unowned: true });
    await collectGarbageForTest();
    expect(control.deref()).toBeUndefined();
    expect(retained.deref()).toBeDefined();

    if (boundary === "closed panel") {
      second.unmount();
    }
    const disposedBeforeRetirement = dispose.mock.calls.length;
    // Retire through the real publisher without keeping the previous projection
    // in this async test's scope across collection.
    (() => {
      const previous = createSessionProjection({}, state.chatMessages);
      if (boundary === "session replacement") {
        state.sessionKey = "agent:main:replacement";
        state.currentSessionId = "replacement-session";
      }
      publishResidentChatMessages(state, previous, createSessionProjection());
    })();
    expect(dispose).toHaveBeenCalledTimes(
      disposedBeforeRetirement + (boundary === "closed panel" ? 0 : 1),
    );
    setData(readData());
    await Promise.resolve();
    flush();
    expect(await collectGarbageUntilCollected([retained, control])).toBe(true);
    expect(retained.deref()).toBeUndefined();
    expect(second.container.textContent).not.toContain("report.pdf");
  },
);
