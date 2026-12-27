/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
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
  };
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

it("lists recent sessions instead of suggestions when any exist", () => {
  const opened: string[] = [];
  const owner = roster([
    row("current", "Current chat", 50),
    { ...row("older", "Older chat", 10), pinned: true, pinnedAt: 5 },
    { key: "agent:main:discord:group:g-1456", kind: "group", channel: "discord", updatedAt: 90 },
    row("newer", "Newer chat", 40),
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
  const rows = [...view.container.querySelectorAll<HTMLButtonElement>(".agent-chat__recent")];
  expect(
    rows.map((entry) => entry.querySelector(".agent-chat__recent-name")?.textContent?.trim()),
  ).toEqual(["Newer chat", "Older chat"]);
  rows[0]!.click();
  expect(opened).toEqual(["agent:main:dashboard:newer"]);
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
