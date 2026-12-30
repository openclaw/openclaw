/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../../../../src/shared/deferred.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import type { SidebarInboxEntry } from "../../components/sidebar-attention-entries.ts";
import { registerSidebarAttentionEnglish } from "../../i18n/locales/en-sidebar-attention.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import { createGatewayHarness } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { DraftWelcome } from "./draft-welcome.tsx";

function row(id: string, label: string, time: number, agent = "main"): GatewaySessionRow {
  return { key: `agent:${agent}:dashboard:${id}`, kind: "direct", label, updatedAt: time };
}

function roster(rows: GatewaySessionRow[], revision = 1) {
  const listeners = new Set<() => void>();
  const listSnapshot = () => ({
    result: sessionsResult(rows, revision),
    loading: false,
    error: null,
    agentId: null,
  });
  return {
    listSnapshot,
    listeners,
    subscribeList(_scope: unknown, notify: (snapshot: ReturnType<typeof listSnapshot>) => void) {
      const update = () => notify(listSnapshot());
      listeners.add(update);
      return () => listeners.delete(update);
    },
    publish: () => listeners.forEach((notify) => notify()),
    refreshList: async () => {},
  };
}

function signedInWelcome(params: {
  shared: boolean;
  personal?: (agentId: unknown) => Promise<SessionsListResult> | SessionsListResult;
  inbox?: readonly SidebarInboxEntry[];
}) {
  const request = vi.fn(async (_method: string, query?: unknown) => {
    const { involvingMe, agentId } = (query ?? {}) as Record<string, unknown>;
    return involvingMe
      ? (params.personal?.(agentId) ?? sessionsResult([]))
      : sessionsResult([row("team", "Someone else's chat", 100)]);
  });
  const harness = createGatewayHarness(createTestGatewayClient(request));
  harness.publish({
    selfUser: undefined,
    hello: {
      ...harness.gateway.snapshot.hello!,
      policy: { hasMultipleSessionSharingIdentities: params.shared },
    },
  });
  const sessions = createTestSessionCapability(harness.gateway);
  // SAFETY: DraftWelcome reads only these application capabilities.
  const application = {
    gateway: harness.gateway,
    sessions,
    sidebarAttention: { entries: params.inbox ?? [], subscribe: () => () => {} },
  } as unknown as ApplicationContext;
  const [options, setOptions] = createSignal<Parameters<typeof DraftWelcome>[0]["options"]>({
    assistantName: "Val",
    assistantAvatar: null,
    sessionKey: "agent:main:main",
    onDraftChange: () => {},
    onSend: () => {},
  });
  const mount = () =>
    mountSolid(() => (
      <ApplicationProvider value={application}>
        <DraftWelcome sessions={sessions} options={options()} />
      </ApplicationProvider>
    )).container;
  return { ...harness, sessions, request, options, setOptions, mount };
}

function recentNames(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll(".agent-chat__recent-name"),
    (name) => name.textContent,
  );
}

it("prepares recents only for their owner and scope, parks display facts, and retires subscriptions", async () => {
  let rosterReads = 0;
  let oldestAt = 1;
  const oldest: GatewaySessionRow = {
    ...row("old", "Oldest", oldestAt),
    get updatedAt() {
      rosterReads += 1;
      return oldestAt;
    },
  };
  const rows = Array.from({ length: 5 }, (_, i) => row(`recent-${i}`, `Recent ${i}`, 100 + i));
  const first = roster([...rows, oldest]);
  let owner = first;
  const options: Parameters<typeof DraftWelcome>[0]["options"] = {
    assistantName: "Assistant",
    assistantAvatar: null,
    sessionKey: "agent:main:main",
    onDraftChange: () => {},
    onSend: () => {},
  };
  const [frame, setFrame] = createSignal({ sessions: owner, options: { ...options } });
  const view = mountSolid(() => <DraftWelcome {...frame()} />);
  const refresh = (patch: Partial<typeof options> = {}) => {
    Object.assign(options, patch);
    setFrame({ sessions: owner, options });
    flush();
  };
  const recentName = () => view.container.querySelector(".agent-chat__recent-name")?.textContent;
  const displayed = () => [recentName(), rosterReads, owner.listeners.size];
  expect(recentName()).toBe("Recent 4");
  expect(first.listeners.size).toBe(1);
  expect(rosterReads).toBeGreaterThan(0);
  rosterReads = 0;

  refresh({ assistantName: "Assistant refreshed" });
  expect(view.container.querySelector("h2")?.textContent).toBe("Assistant refreshed");
  expect(rosterReads).toBe(0);
  refresh({ fadeSecondaryContent: true });
  expect(first.listeners.size).toBe(0);
  oldest.label = "Moved newest";
  oldestAt = 1000;
  rows[4]!.label = "Changed while hidden";
  first.publish();
  for (const name of ["Typing a", "Typing ab", "Typing abc"]) {
    refresh({ assistantName: name });
  }
  expect(displayed()).toEqual(["Recent 4", 0, 0]);

  refresh({ fadeSecondaryContent: false });
  expect(rosterReads).toBeGreaterThan(0);
  expect(recentName()).toBe("Moved newest");
  expect(view.container.textContent).toContain("Changed while hidden");
  const recent = view.container.querySelector<HTMLButtonElement>(".agent-chat__recent")!;
  recent.focus();
  oldest.label = "Visible newest";
  first.publish();
  flush();
  expect(recentName()).toBe("Visible newest");
  expect(document.activeElement).toBe(recent);
  oldest.sessionId = "replacement-session";
  first.publish();
  flush();
  expect(recentName()).toBe("Visible newest");
  expect(recent.isConnected).toBe(false);

  const second = roster([row("recent", "Other agent", 1, "other")], 2);
  owner = second;
  refresh({ sessionKey: "agent:other:main" });
  await waitForSolid(() => expect(recentName()).toBe("Other agent"));
  expect(recent.isConnected).toBe(false);
  expect(first.listeners.size).toBe(0);
  expect(second.listeners.size).toBe(1);
  rosterReads = 0;
  first.publish();
  flush();
  expect(displayed()).toEqual(["Other agent", 0, 1]);
  view.unmount();
  expect(second.listeners.size).toBe(0);
});

it("opens recent web and channel sessions in activity order instead of showing suggestions", () => {
  const opened: string[] = [];
  const owner = roster([
    row("current", "Current chat", 100),
    row("elsewhere", "Other agent", 100, "other"),
    { ...row("archived", "Archived chat", 100), archived: true },
    { ...row("older", "Older chat", 10), pinned: true, pinnedAt: 5 },
    { key: "agent:main:discord:group:g-1456", kind: "group", channel: "discord", updatedAt: 90 },
    { key: "agent:main:telegram:direct:42", kind: "direct", label: "Travel plans", updatedAt: 30 },
    {
      key: "agent:main:discord:channel:123:thread:456",
      kind: "group",
      label: "Release thread",
      updatedAt: 60,
    },
    row("newer", "Newer chat", 40),
    row("oldest", "Oldest chat", 1),
  ]);
  const view = mountSolid(() => (
    <DraftWelcome
      sessions={owner}
      options={{
        assistantName: "Val",
        assistantAvatar: null,
        sessionKey: "agent:main:dashboard:current",
        onDraftChange: () => {},
        onSend: () => {},
        onOpenSession: (key) => opened.push(key),
      }}
    />
  ));
  expect(view.container.textContent).toContain("Recent sessions");
  expect(view.container.querySelector(".agent-chat__suggestion")).toBeNull();
  expect(recentNames(view.container)).toEqual([
    "Discord Group",
    "Release thread",
    "Newer chat",
    "Travel plans",
    "Older chat",
  ]);
  for (const button of view.container.querySelectorAll<HTMLButtonElement>(".agent-chat__recent")) {
    button.click();
  }
  expect(opened).toEqual([
    "agent:main:discord:group:g-1456",
    "agent:main:discord:channel:123:thread:456",
    "agent:main:dashboard:newer",
    "agent:main:telegram:direct:42",
    "agent:main:dashboard:older",
  ]);
});

it("inserts the displayed tour suggestion into the draft", () => {
  const drafts: string[] = [];
  const view = mountSolid(() => (
    <DraftWelcome
      sessions={roster([])}
      options={{
        assistantName: "Val",
        assistantAvatar: null,
        sessionKey: "agent:main:dashboard:current",
        operatorAuth: { role: "operator", scopes: ["operator.read"] },
        onDraftChange: (draft) => drafts.push(draft),
        onSend: () => {},
      }}
    />
  ));
  const tour = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.textContent?.includes("Tour OpenClaw’s code and docs"),
  );
  expect(tour).toBeDefined();
  tour!.click();
  expect(drafts).toEqual(["Tour OpenClaw’s code and docs"]);
});

it("shows only the viewer's sessions on a shared Gateway", async () => {
  const late = createDeferredCore<SessionsListResult>();
  const welcome = signedInWelcome({
    shared: true,
    personal: (agentId) =>
      agentId === "main"
        ? late.promise
        : sessionsResult([row("mine", "Shared with me", 1, "research")]),
  });
  await welcome.sessions.refresh({ agentId: "main" });
  const container = welcome.mount();
  const isBlank = () =>
    recentNames(container).length === 0 && !container.querySelector(".agent-chat__suggestion");
  expect(isBlank()).toBe(true);

  welcome.publish({ selfUser: { id: "alice" } });
  flush();
  await waitForSolid(() =>
    expect(welcome.request).toHaveBeenCalledWith(
      "sessions.list",
      expect.objectContaining({ involvingMe: true, agentId: "main" }),
    ),
  );
  expect(isBlank()).toBe(true);

  welcome.setOptions({ ...welcome.options(), sessionKey: "agent:research:main" });
  flush();
  await waitForSolid(() => expect(recentNames(container)).toEqual(["Shared with me"]));
  late.resolve(sessionsResult([row("late", "Previous agent", 200)]));
  await late.promise;
  flush();
  expect(recentNames(container)).toEqual(["Shared with me"]);

  const reads = welcome.request.mock.calls.length;
  for (const fadeSecondaryContent of [true, false]) {
    welcome.setOptions({ ...welcome.options(), fadeSecondaryContent });
    flush();
    expect(recentNames(container)).toEqual(["Shared with me"]);
  }
  expect(welcome.request).toHaveBeenCalledTimes(reads);
});

it("keeps every recent session while one person uses the Gateway", async () => {
  const welcome = signedInWelcome({ shared: false });
  await welcome.sessions.refresh({ agentId: "main" });
  const container = welcome.mount();
  expect(recentNames(container)).toEqual(["Someone else's chat"]);
  welcome.publish({ selfUser: { id: "alice" } });
  flush();
  expect(recentNames(container)).toEqual(["Someone else's chat"]);
  expect(welcome.request).not.toHaveBeenCalledWith(
    "sessions.list",
    expect.objectContaining({ involvingMe: true }),
  );
});

it("marks unread sessions and names who mentioned the viewer", async () => {
  registerSidebarAttentionEnglish();
  const mentioned = row("mentioned", "Review the layout", 2);
  const welcome = signedInWelcome({
    shared: true,
    personal: () => sessionsResult([{ ...mentioned, unread: true }, row("read", "Notes", 1)]),
    inbox: [
      {
        type: "mention",
        category: "mentions",
        dismissal: null,
        requiresAction: true,
        severity: "neutral",
        mention: {
          id: "mention-1",
          senderProfileId: "maya",
          senderLabel: "Maya",
          sessionKey: mentioned.key,
          agentId: "main",
          sessionTitle: "Review the layout",
          messageId: "message-1",
          createdAt: 1,
          expiresAt: 2,
        },
      },
    ],
  });
  welcome.publish({ selfUser: { id: "alice" } });
  const container = welcome.mount();
  await waitForSolid(() => expect(recentNames(container)).toEqual(["Review the layout", "Notes"]));
  const rows = [...container.querySelectorAll(".agent-chat__recent")];
  expect(
    rows.map((entry) => [
      entry.querySelector(".agent-chat__recent-sub")?.textContent,
      Boolean(entry.querySelector('[aria-label="Unread"]')),
    ]),
  ).toEqual([
    ["Maya mentioned you", true],
    [undefined, false],
  ]);
});
