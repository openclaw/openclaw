/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context-types.ts";
import type { SidebarInboxEntry } from "../sidebar-attention-entries.ts";
import { bindOwnerAlertLink } from "./owner-alert-link.ts";

const opened = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
// mock-isolation: the Inbox action's dialogs are owned and tested by open-browser-approval.
vi.mock("../../lib/openclaw-id/open-browser-approval.ts", () => ({ openOwnerInboxAction: opened }));

function inbox() {
  const listeners = new Set<() => void>();
  const attention = {
    entries: [] as SidebarInboxEntry[],
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refreshOpenClawId: vi.fn(),
  };
  const context = {
    sidebarAttention: attention,
    gateway: { snapshot: { client: {} } },
  } as unknown as ApplicationContext;
  const list = (...entries: SidebarInboxEntry[]) => {
    attention.entries = entries;
    listeners.forEach((listener) => listener());
  };
  return { context, attention, list, listeners };
}

const browserRow = {
  type: "attention",
  category: "system",
  kind: "openClawIdBrowserRequest",
  severity: "warning",
  icon: "monitor",
  requiresAction: true,
  dismissal: null,
  signature: "browser",
  label: "Browser request from Josh",
  action: { kind: "openClawIdBrowserApproval", remote: true, label: "Approve new device" },
} as SidebarInboxEntry;

describe("OpenClaw ID owner alert links", () => {
  afterEach(() => {
    opened.mockClear();
    window.history.replaceState(null, "", "/");
  });

  it("drops the link and opens its Inbox row's action once the row is listed", async () => {
    window.history.replaceState(null, "", "/chat?session=main&openclawId=approve-browser");
    const { context, list, listeners } = inbox();

    bindOwnerAlertLink(context);
    expect(window.location.search).toBe("?session=main");
    expect(opened).not.toHaveBeenCalled();

    list(browserRow);
    list(browserRow);
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    expect(opened.mock.calls[0]![1]).toEqual(
      browserRow.type === "attention" ? browserRow.action : null,
    );
    expect(listeners.size).toBe(0);
  });

  it("opens nothing for an unknown link or a connection without the row", () => {
    window.history.replaceState(null, "", "/?openclawId=approve-everything");
    const unknown = inbox();
    bindOwnerAlertLink(unknown.context);
    expect(window.location.search).toBe("");
    expect(unknown.listeners.size).toBe(0);

    window.history.replaceState(null, "", "/?openclawId=move-keys");
    const member = inbox();
    const unbind = bindOwnerAlertLink(member.context);
    member.list(browserRow);
    unbind();
    expect(opened).not.toHaveBeenCalled();
    expect(member.listeners.size).toBe(0);
  });
});
