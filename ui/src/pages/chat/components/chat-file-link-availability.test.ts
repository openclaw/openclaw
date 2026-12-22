/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { SessionWorkspaceStatResult } from "../../../api/types.ts";
import {
  applyCachedFileLinkAvailability,
  checkFileLinkAvailability,
} from "./chat-file-link-availability.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

function render(html: string) {
  document.body.innerHTML = html;
  return [...document.body.getElementsByTagName("a")];
}

function host(answer: (files: { path: string }[]) => SessionWorkspaceStatResult | null) {
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => answer(files));
  return { state: { sessions: { statFiles } } as unknown as SessionWorkspaceHost, statFiles };
}

const missingFor = (missing: string[]) => (files: { path: string }[]) => ({
  sessionKey: "agent:main:main",
  files: files.map(({ path }) => ({
    path,
    status: missing.includes(path) ? ("missing" as const) : ("file" as const),
  })),
});

it("turns links the Gateway cannot open into text and reuses answers", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const { state, statFiles } = host(missingFor(["~/remote/reset.sh"]));
  const links = render(
    '<div data-entry-id="e1"><a data-file-path="~/remote/reset.sh"><code>reset.sh</code></a>' +
      '<a data-file-path="src/app.ts">app.ts</a></div>' +
      '<div data-file-session-key="agent:main:subagent:x"><a data-file-path="src/app.ts">a</a></div>',
  );

  await checkFileLinkAvailability(state, workspace, links);

  expect(statFiles.mock.calls).toEqual([
    [
      "agent:main:main",
      [
        { path: "~/remote/reset.sh", messageEntryId: "e1" },
        { path: "src/app.ts", messageEntryId: "e1" },
      ],
      { agentId: "main" },
    ],
    ["agent:main:subagent:x", [{ path: "src/app.ts" }], { agentId: "main" }],
  ]);
  expect(document.body.innerHTML).toContain(
    '<span data-file-path="~/remote/reset.sh"><code>reset.sh</code></span>',
  );
  expect(document.body.getElementsByTagName("a")).toHaveLength(2);

  await checkFileLinkAvailability(
    state,
    workspace,
    render('<div data-entry-id="e1"><a data-file-path="~/remote/reset.sh">reset.sh</a></div>'),
  );
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(document.body.getElementsByTagName("a")).toHaveLength(0);
});

it("keeps keyboard focus on a link that turns into text", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const { state } = host(missingFor(["~/remote/reset.sh"]));
  const links = render('<a tabindex="0" data-file-path="~/remote/reset.sh">reset.sh</a>');
  links[0]!.focus();
  await checkFileLinkAvailability(state, workspace, links);
  expect(document.activeElement?.outerHTML).toBe(
    '<span data-file-path="~/remote/reset.sh" tabindex="-1">reset.sh</span>',
  );
});

it("keeps links when the Gateway cannot answer or answers out of order", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  for (const answer of [
    () => null,
    (files: { path: string }[]) => missingFor([])(files.toReversed()),
  ]) {
    const { state, statFiles } = host(answer);
    const links = render('<a data-file-path="src/a.ts">a</a><a data-file-path="src/b.ts">b</a>');
    await checkFileLinkAvailability(state, workspace, links);
    await checkFileLinkAvailability(state, workspace, links);
    expect(statFiles).toHaveBeenCalledTimes(2);
    expect(document.body.getElementsByTagName("a")).toHaveLength(2);
  }
});

it("does not probe a workspace the session row says this viewer cannot read", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const { state, statFiles } = host(missingFor([]));
  Object.assign(state, { sessionWorkspaceReadDisabledReason: "Your operator role requires…" });
  const links = render(
    '<a data-file-path="src/a.ts">a</a>' +
      '<div data-file-session-key="agent:main:subagent:x"><a data-file-path="src/b.ts">b</a></div>',
  );
  await checkFileLinkAvailability(state, workspace, links);
  expect(statFiles.mock.calls).toEqual([
    ["agent:main:subagent:x", [{ path: "src/b.ts" }], { agentId: "main" }],
  ]);
  expect(document.body.getElementsByTagName("a")).toHaveLength(2);
});

it("pre-unlinks cached missing links synchronously and re-links only if later found", async () => {
  sessionStorage.clear();
  const owner = {
    connected: true,
    connectionEpoch: 1,
    settings: { gatewayUrl: "wss://gateway-a.example" },
    client: { recoveryScope: "viewer-a", recoveryScopeReady: true },
  };
  const workspace1 = {
    sessionKey: "agent:main:cache-test",
    agentId: "main",
  } as SessionWorkspaceState;
  const { state: state1 } = host(missingFor(["missing.ts"]));
  Object.assign(state1, owner);
  await checkFileLinkAvailability(
    state1,
    workspace1,
    render('<a data-file-path="missing.ts"><code>missing.ts</code></a>'),
  );
  expect(document.body.getElementsByTagName("a")).toHaveLength(0);

  // Fresh DOM + fresh workspace (simulates Cmd+R reload or remounted pane) for same Gateway/viewer.
  const workspace2 = {
    sessionKey: "agent:main:cache-test",
    agentId: "main",
  } as SessionWorkspaceState;
  let resolveStat: ((value: SessionWorkspaceStatResult) => void) | undefined;
  const statFiles = vi.fn(
    () =>
      new Promise<SessionWorkspaceStatResult>((resolve) => {
        resolveStat = resolve;
      }),
  );
  const state2 = {
    sessions: { statFiles },
    ...owner,
    connectionEpoch: 2,
  } as unknown as SessionWorkspaceHost;
  const freshLinks = render(
    '<a data-file-path="missing.ts"><code>missing.ts</code></a><a data-file-path="new.ts"><code>new.ts</code></a>',
  );
  const current = applyCachedFileLinkAvailability(state2, workspace2, freshLinks);
  // Cached missing link is unlinked synchronously before statFiles runs.
  expect(document.body.querySelector('span[data-file-path="missing.ts"]')).not.toBeNull();
  expect(document.body.querySelector('a[data-file-path="new.ts"]')).not.toBeNull();

  const pending = checkFileLinkAvailability(state2, workspace2, current);
  // Still unlinked (no red flash while pending); uncached anchor carries data-file-stat-pending.
  expect(document.body.querySelector('span[data-file-path="missing.ts"]')).not.toBeNull();
  expect(
    document.body
      .querySelector('a[data-file-path="new.ts"]')
      ?.hasAttribute("data-file-stat-pending"),
  ).toBe(true);

  resolveStat?.({
    sessionKey: workspace2.sessionKey,
    files: [
      { path: "missing.ts", status: "file" },
      { path: "new.ts", status: "file" },
    ],
  });
  await pending;
  // Re-linked once the Gateway reports the file now exists, and pending attribute cleared.
  expect(document.body.querySelector('a[data-file-path="missing.ts"]')).not.toBeNull();
  expect(
    document.body
      .querySelector('a[data-file-path="new.ts"]')
      ?.hasAttribute("data-file-stat-pending"),
  ).toBe(false);
});

it("scopes persisted file-link results to Gateway, viewer, agent, and active connections", async () => {
  sessionStorage.clear();
  const workspace = {
    sessionKey: "agent:main:shared-session",
    agentId: "main",
  } as SessionWorkspaceState;
  const gatewayA = host(missingFor(["secret.ts"]));
  Object.assign(gatewayA.state, {
    connected: true,
    connectionEpoch: 1,
    settings: { gatewayUrl: "wss://gateway-a.example" },
    client: { recoveryScope: "viewer-a", recoveryScopeReady: true },
  });
  await checkFileLinkAvailability(
    gatewayA.state,
    workspace,
    render('<a data-file-path="secret.ts">secret.ts</a>'),
  );
  expect(document.body.querySelector('span[data-file-path="secret.ts"]')).not.toBeNull();

  const cases: Array<{
    name: string;
    state: Partial<SessionWorkspaceHost>;
    workspace?: Pick<SessionWorkspaceState, "sessionKey" | "agentId">;
  }> = [
    {
      name: "different Gateway",
      state: {
        connected: true,
        settings: { gatewayUrl: "wss://gateway-b.example" },
        client: {
          recoveryScope: "viewer-a",
          recoveryScopeReady: true,
        } as SessionWorkspaceHost["client"],
      },
    },
    {
      name: "different viewer",
      state: {
        connected: true,
        settings: { gatewayUrl: "wss://gateway-a.example" },
        client: {
          recoveryScope: "viewer-b",
          recoveryScopeReady: true,
        } as SessionWorkspaceHost["client"],
      },
    },
    {
      name: "different agent",
      state: {
        connected: true,
        settings: { gatewayUrl: "wss://gateway-a.example" },
        client: {
          recoveryScope: "viewer-a",
          recoveryScopeReady: true,
        } as SessionWorkspaceHost["client"],
      },
      workspace: { sessionKey: "agent:main:shared-session", agentId: "research" },
    },
    {
      name: "offline connection",
      state: {
        connected: false,
        settings: { gatewayUrl: "wss://gateway-a.example" },
        client: {
          recoveryScope: "viewer-a",
          recoveryScopeReady: true,
        } as SessionWorkspaceHost["client"],
      },
    },
    {
      name: "unready recovery scope",
      state: {
        connected: true,
        settings: { gatewayUrl: "wss://gateway-a.example" },
        client: {
          recoveryScope: "viewer-a",
          recoveryScopeReady: false,
        } as SessionWorkspaceHost["client"],
      },
    },
  ];

  for (const testCase of cases) {
    const links = render('<a data-file-path="secret.ts">secret.ts</a>');
    const result = applyCachedFileLinkAvailability(
      testCase.state as SessionWorkspaceHost,
      testCase.workspace ?? workspace,
      links,
    );
    expect(result[0]?.tagName, testCase.name).toBe("A");
    expect(
      document.body.querySelector('a[data-file-path="secret.ts"]'),
      testCase.name,
    ).not.toBeNull();
  }

  // Same workspace across a reconnect invalidates in-memory availability and revalidates.
  gatewayA.state.connectionEpoch = 2;
  gatewayA.statFiles.mockResolvedValueOnce({
    sessionKey: workspace.sessionKey,
    files: [{ path: "secret.ts", status: "file" }],
  });
  await checkFileLinkAvailability(
    gatewayA.state,
    workspace,
    render('<a data-file-path="secret.ts">secret.ts</a>'),
  );
  expect(gatewayA.statFiles).toHaveBeenCalledTimes(2);
  expect(document.body.querySelector('a[data-file-path="secret.ts"]')).not.toBeNull();
});

it("preserves ancestor session and message context when revalidating cached-missing and scope-changed unlinked spans", async () => {
  sessionStorage.clear();
  const workspaceA = { sessionKey: "agent:main:a", agentId: "main" } as SessionWorkspaceState;
  const { state, statFiles } = host(() => null);
  Object.assign(state, {
    connected: true,
    connectionEpoch: 1,
    settings: { gatewayUrl: "wss://gateway-a.example" },
    client: { recoveryScope: "viewer-a", recoveryScopeReady: true },
  });

  // 1. Seed cached-missing for src/report.md under session B / entry-b while viewing session A.
  statFiles.mockResolvedValueOnce({
    sessionKey: "agent:main:b",
    files: [{ path: "src/report.md", status: "missing" }],
  });
  const firstLinks = render(
    '<div data-file-session-key="agent:main:b" data-file-entry-id="entry-b"><a data-file-path="src/report.md">report.md</a></div>',
  );
  await checkFileLinkAvailability(state, workspaceA, firstLinks);
  expect(statFiles).toHaveBeenLastCalledWith(
    "agent:main:b",
    [{ path: "src/report.md", messageEntryId: "entry-b" }],
    { agentId: "main" },
  );

  // 2. Fresh render on session A pre-unlinks from persisted cache, then revalidates against session B + entry-b (not session A).
  const freshWorkspaceA = { sessionKey: "agent:main:a", agentId: "main" } as SessionWorkspaceState;
  const preUnlinked = applyCachedFileLinkAvailability(
    state,
    freshWorkspaceA,
    render(
      '<div data-file-session-key="agent:main:b" data-file-entry-id="entry-b"><a data-file-path="src/report.md">report.md</a></div>',
    ),
  );
  expect(preUnlinked[0]?.tagName).toBe("SPAN");

  statFiles.mockResolvedValueOnce({
    sessionKey: "agent:main:b",
    files: [{ path: "src/report.md", status: "file" }],
  });
  await checkFileLinkAvailability(state, freshWorkspaceA, preUnlinked);
  expect(statFiles).toHaveBeenLastCalledWith(
    "agent:main:b",
    [{ path: "src/report.md", messageEntryId: "entry-b" }],
    { agentId: "main" },
  );
  expect(document.body.querySelector('a[data-file-path="src/report.md"]')).not.toBeNull();

  // 3. Scope-change recheck on an existing unlinked span beneath data-entry-id preserves messageEntryId.
  const entryLinks = render(
    '<div data-entry-id="entry-a"><a data-file-path="src/notes.md">notes.md</a></div>',
  );
  statFiles.mockResolvedValueOnce({
    sessionKey: "agent:main:a",
    files: [{ path: "src/notes.md", status: "missing" }],
  });
  await checkFileLinkAvailability(state, freshWorkspaceA, entryLinks, "scope-1");
  const unlinkedSpan = document.body.querySelector<HTMLElement>(
    'span[data-file-path="src/notes.md"]',
  )!;
  expect(unlinkedSpan).not.toBeNull();

  statFiles.mockResolvedValueOnce({
    sessionKey: "agent:main:a",
    files: [{ path: "src/notes.md", status: "file" }],
  });
  await checkFileLinkAvailability(state, freshWorkspaceA, [unlinkedSpan], "scope-2");
  expect(statFiles).toHaveBeenLastCalledWith(
    "agent:main:a",
    [{ path: "src/notes.md", messageEntryId: "entry-a" }],
    { agentId: "main" },
  );
  expect(document.body.querySelector('a[data-file-path="src/notes.md"]')).not.toBeNull();
});
