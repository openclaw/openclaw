/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../app/context.ts";
import { createGatewayHarness, client } from "../app/overlays-access.test-support.ts";
import { disposeSidebarContextLifecycles } from "../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createSessionsHarness } from "../test-helpers/app-sidebar.ts";
import { emptySidebarAttentionStore } from "../test-helpers/application-context-fixtures.ts";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import type { SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import { renderSidebarOutboxItem } from "./sidebar-outbox-item.tsx";

afterEach(() => {
  cleanupSolid();
  disposeSidebarContextLifecycles();
});

it.each([
  ["reconnecting", false, true, 1, "Your message needs review", "Edited title"],
  ["connected", false, false, 1, "Couldn’t send your message.", "Generated title"],
  ["connected", true, true, 1, "Your message needs review", "Display title"],
  ["connected", true, false, 1, "Couldn’t complete your command.", "Conversation"],
  ["connected", false, true, 3, "3 of your messages need review", "Display title"],
  ["connected", false, false, 2, "Couldn’t send 2 messages.", "Generated title"],
  ["connected", true, false, 2, "Couldn’t complete 2 commands.", "Conversation"],
] as const)("reviews %s %s %s ×%s: %s", (phase, command, held, count, title, conversation) => {
  const request = vi.fn(async () => ({}));
  const harness = createGatewayHarness(client(request));
  harness.update({ phase });
  const head: Extract<SidebarInboxEntry, { type: "outbox" }> = {
    type: "outbox",
    category: "system",
    id: "pending-1",
    sessionKey: "agent:writer:review",
    agentId: "writer",
    held,
    command,
    severity: held ? "warning" : "error",
    requiresAction: true,
    dismissal: { kind: "outbox", signature: "pending-1" },
  };
  const members = Array.from({ length: count }, (_, index) =>
    index === 0
      ? head
      : {
          ...head,
          id: `pending-${index + 1}`,
          dismissal: { kind: "outbox" as const, signature: `pending-${index + 1}` },
        },
  );
  const entry = count > 1 ? { ...head, members } : head;
  let entries: readonly SidebarInboxEntry[] = [entry];
  const navigate = vi.fn();
  const sessions = createSessionsHarness("writer", [entry.sessionKey]);
  sessions.publish({
    result: {
      ...sessions.result,
      sessions: [
        {
          ...sessions.row(entry.sessionKey),
          label: phase === "reconnecting" ? "Edited title" : undefined,
          displayName: held ? "Display title" : entry.sessionKey,
          derivedTitle: command && !held ? undefined : "Generated title",
        },
      ],
    },
  });
  const context = {
    ...createContext(harness.gateway, sessions.sessions),
    basePath: "/team",
    navigate,
    sidebarAttention: {
      mentions: null,
      ...emptySidebarAttentionStore,
      get entries() {
        return entries;
      },
      activate() {
        throw new Error("not used by renderer");
      },
      dismiss: vi.fn(),
    },
  } satisfies ApplicationContext;
  const { container } = mountSolid(() =>
    renderSidebarOutboxItem({ entry, onNavigate: navigate }, context),
  );
  flush();
  const link = container.querySelector<HTMLAnchorElement>("a")!;
  expect(link.textContent).toBe("Review");
  expect(link.getAttribute("aria-label")).toBe("Review in chat");
  expect(link.getAttribute("href")).toBe("/team/chat/writer/review");
  const tooltip = container.querySelector<HTMLElement & { content: string }>("openclaw-tooltip");
  expect(container.querySelector(".sidebar-issues-panel__entity")?.textContent).toBe(title);
  expect(container.querySelector(".sidebar-issues-panel__state")?.textContent).toBe(conversation);
  expect(tooltip?.content).toBe(
    "Open the conversation to review it before trying again." +
      (phase === "reconnecting" ? " Reconnect to the Gateway before trying again." : ""),
  );
  expect(container.querySelector("p, .sidebar-issues-panel__actions, button")).toBeNull();
  expect(container.querySelector(".sidebar-outbox-row__offline")?.textContent ?? null).toBe(
    phase === "reconnecting" ? "· Disconnected" : null,
  );
  link.click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("chat", {
    pathname: "/team/chat/writer/review",
    search: "?__openclawComposerFocus=1",
  });
  expect(request).not.toHaveBeenCalled();
  expect(vi.mocked(context.sidebarAttention.dismiss).mock.calls).toEqual(
    members.map((member) => [member.dismissal]),
  );
  expect(entries).toEqual([entry]);
  entries = [];
  link.click();
  expect(navigate).toHaveBeenCalledOnce();
  entries = [entry];
  harness.gateway.connectionRevision += 1;
  link.click();
  expect(navigate).toHaveBeenCalledOnce();
});
