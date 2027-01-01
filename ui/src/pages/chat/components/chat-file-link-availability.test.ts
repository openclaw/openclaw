/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { SessionWorkspaceStatResult } from "../../../api/types.ts";
import { checkFileLinkAvailability } from "./chat-file-link-availability.ts";
import {
  clearWorkspaceTimer,
  retireSessionWorkspaceFileLinks,
} from "./chat-session-workspace-state.ts";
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

async function flushPromises() {
  for (let index = 0; index < 20; index++) {
    await Promise.resolve();
  }
}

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

it("dispatches a session's 64-file chunks in 64-file batches", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const links = render(
    Array.from(
      { length: 65 },
      (_, index) => `<a data-file-path="src/f${index}.ts">f${index}</a>`,
    ).join(""),
  );
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => missingFor([])(files));
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

  await checkFileLinkAvailability(state, workspace, links);
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(statFiles.mock.calls[0]![1]).toHaveLength(64);
  expect(statFiles.mock.calls[1]![1]).toHaveLength(1);
});

it("dispatches session groups in one transcript concurrently", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const links = render(
    '<div data-entry-id="e1"><a data-file-path="docs/deleted.md">deleted</a></div>' +
      '<div data-file-session-key="agent:main:subagent:x"><a data-file-path="docs/other.md">other</a></div>',
  );
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) =>
    missingFor(["docs/deleted.md"])(files),
  );
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

  await checkFileLinkAvailability(state, workspace, links);
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(statFiles.mock.calls[0]![0]).toBe("agent:main:main");
  expect(statFiles.mock.calls[1]![0]).toBe("agent:main:subagent:x");
  expect(document.body.innerHTML).toContain(
    '<span data-file-path="docs/deleted.md">deleted</span>',
  );
});

it("drops answers from a retired availability scope", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const links = render('<a data-file-path="docs/deleted.md">deleted</a>');
  let settleOld: ((result: SessionWorkspaceStatResult) => void) | undefined;
  const statFiles = vi.fn(
    async () =>
      new Promise<SessionWorkspaceStatResult>((resolve) => {
        settleOld = resolve;
      }),
  );
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

  const oldScan = checkFileLinkAvailability(state, workspace, links, "old-scope");
  expect(settleOld).toBeDefined();
  await checkFileLinkAvailability(state, workspace, [], "new-scope");
  settleOld!({
    sessionKey: "agent:main:main",
    files: [{ path: "docs/deleted.md", status: "missing" }],
  });
  await oldScan;
  expect(document.body.getElementsByTagName("a")).toHaveLength(1);
});

it("dispatches a later scan concurrently with an active scope's pending request", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const firstLinks = render('<a data-file-path="docs/first.md">first</a>');
  const secondAnchor = document.createElement("a");
  secondAnchor.dataset.filePath = "docs/deleted.md";
  secondAnchor.textContent = "deleted";
  document.body.append(secondAnchor);
  let releaseFirst: (() => void) | undefined;
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
    if (statFiles.mock.calls.length === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    return missingFor(["docs/deleted.md"])(files);
  });
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

  const firstScan = checkFileLinkAvailability(state, workspace, firstLinks);
  const secondScan = checkFileLinkAvailability(state, workspace, [secondAnchor]);
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(releaseFirst).toBeDefined();

  releaseFirst!();
  await Promise.all([firstScan, secondScan]);
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(document.body.querySelector('span[data-file-path="docs/deleted.md"]')).not.toBeNull();
});

it("dispatches a new chat's scan concurrently with an in-flight request", async () => {
  const firstWorkspace = {
    sessionKey: "agent:main:main",
    agentId: "main",
  } as SessionWorkspaceState;
  const secondWorkspace = {
    sessionKey: "agent:main:other",
    agentId: "main",
  } as SessionWorkspaceState;
  const firstAnchor = document.createElement("a");
  firstAnchor.dataset.filePath = "docs/first.md";
  firstAnchor.textContent = "first";
  const secondAnchor = document.createElement("a");
  secondAnchor.dataset.filePath = "docs/deleted.md";
  secondAnchor.textContent = "deleted";
  document.body.replaceChildren(firstAnchor, secondAnchor);
  let releaseFirst: (() => void) | undefined;
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
    if (statFiles.mock.calls.length === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    return missingFor(["docs/deleted.md"])(files);
  });
  const state = {
    sessions: { statFiles },
    sessionWorkspaceState: firstWorkspace,
  } as unknown as SessionWorkspaceHost;

  const firstScan = checkFileLinkAvailability(state, firstWorkspace, [firstAnchor], "shared-scope");
  expect(statFiles).toHaveBeenCalledTimes(1);
  expect(releaseFirst).toBeDefined();

  state.sessionWorkspaceState = secondWorkspace;
  const secondScan = checkFileLinkAvailability(
    state,
    secondWorkspace,
    [secondAnchor],
    "shared-scope",
  );
  expect(statFiles).toHaveBeenCalledTimes(2);

  releaseFirst!();
  await Promise.all([firstScan, secondScan]);
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(document.body.querySelector('span[data-file-path="docs/deleted.md"]')).not.toBeNull();
});

it("dispatches a forwarded link concurrently with a local link", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const localAnchor = document.createElement("a");
  localAnchor.dataset.filePath = "docs/local.md";
  localAnchor.textContent = "local";
  const forwardedAnchor = document.createElement("a");
  forwardedAnchor.dataset.filePath = "docs/deleted.md";
  forwardedAnchor.textContent = "deleted";
  const forwardedGroup = document.createElement("div");
  forwardedGroup.dataset.fileSessionKey = "agent:main:forwarded";
  forwardedGroup.append(forwardedAnchor);
  document.body.replaceChildren(localAnchor, forwardedGroup);
  let releaseLocal: (() => void) | undefined;
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
    if (statFiles.mock.calls.length === 1) {
      await new Promise<void>((resolve) => {
        releaseLocal = resolve;
      });
    }
    return missingFor(["docs/deleted.md"])(files);
  });
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

  const pending = checkFileLinkAvailability(
    state,
    workspace,
    [localAnchor, forwardedAnchor],
    "shared-scope",
  );
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(statFiles.mock.calls[1]![0]).toBe("agent:main:forwarded");
  expect(releaseLocal).toBeDefined();

  releaseLocal!();
  await pending;
  expect(document.body.querySelector('span[data-file-path="docs/deleted.md"]')).not.toBeNull();
});

it("starts a fresh dispatch for a permission change and rechecks after busy admission clears", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const firstAnchor = document.createElement("a");
    firstAnchor.dataset.filePath = "docs/first.md";
    firstAnchor.textContent = "first";
    const secondAnchor = document.createElement("a");
    secondAnchor.dataset.filePath = "docs/deleted.md";
    secondAnchor.textContent = "deleted";
    document.body.replaceChildren(firstAnchor, secondAnchor);
    let releaseOld: (() => void) | undefined;
    let oldReleased = false;
    const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
      if (statFiles.mock.calls.length === 1) {
        return new Promise<SessionWorkspaceStatResult>((resolve) => {
          releaseOld = () => {
            oldReleased = true;
            resolve({
              sessionKey: "agent:main:main",
              files: files.map(({ path }) => ({ path, status: "file" as const })),
            });
          };
        });
      }
      if (!oldReleased) {
        return {
          sessionKey: "agent:main:main",
          files: files.map(({ path }) => ({
            path,
            status: "unknown" as const,
            retryable: true,
          })),
        };
      }
      return missingFor(["docs/deleted.md"])(files);
    });
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

    const firstScan = checkFileLinkAvailability(state, workspace, [firstAnchor], "guarded");
    expect(releaseOld).toBeDefined();

    const secondScan = checkFileLinkAvailability(state, workspace, [secondAnchor], "full");
    await secondScan;
    expect(statFiles).toHaveBeenCalledTimes(4);
    expect(document.body.querySelector('span[data-file-path="docs/deleted.md"]')).toBeNull();

    releaseOld!();
    await firstScan;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(5);
    expect(document.body.querySelector('span[data-file-path="docs/deleted.md"]')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("rechecks a transient worker refusal before caching an availability answer", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
    if (statFiles.mock.calls.length === 1) {
      return {
        sessionKey: "agent:main:main",
        files: files.map(({ path }) => ({
          path,
          status: "unknown" as const,
          retryable: true,
        })),
      };
    }
    return missingFor(["docs/deleted.md"])(files);
  });
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
  const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

  await checkFileLinkAvailability(state, workspace, links);

  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(document.body.innerHTML).toContain(
    '<span data-file-path="docs/deleted.md">deleted</span>',
  );
});

it("schedules a bounded recheck after an exhausted transient answer", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
      if (statFiles.mock.calls.length <= 3) {
        return {
          sessionKey: "agent:main:main",
          files: files.map(({ path }) => ({
            path,
            status: "unknown" as const,
            retryable: true,
          })),
        };
      }
      return missingFor(["docs/deleted.md"])(files);
    });
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

    await checkFileLinkAvailability(state, workspace, links);
    expect(statFiles).toHaveBeenCalledTimes(3);
    expect(document.body.getElementsByTagName("a")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(4);
    expect(document.body.innerHTML).toContain(
      '<span data-file-path="docs/deleted.md">deleted</span>',
    );
  } finally {
    vi.useRealTimers();
  }
});

it("bounds delayed rechecks for a persistently transient answer", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => ({
      sessionKey: "agent:main:main",
      files: files.map(({ path }) => ({
        path,
        status: "unknown" as const,
        retryable: true,
      })),
    }));
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

    await checkFileLinkAvailability(state, workspace, links);
    expect(statFiles).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(6);

    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(9);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(9);
    expect(document.body.getElementsByTagName("a")).toHaveLength(1);

    const exhaustedLink = document.body.getElementsByTagName("a")[0]!;
    await checkFileLinkAvailability(state, workspace, [exhaustedLink]);
    expect(statFiles).toHaveBeenCalledTimes(9);

    await checkFileLinkAvailability(state, workspace, [exhaustedLink], "refreshed-scope");
    expect(statFiles).toHaveBeenCalledTimes(12);
  } finally {
    vi.useRealTimers();
  }
});

it("gives each deferred link its own retry due time", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    let firstCalls = 0;
    let secondCalls = 0;
    const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
      if (files[0]?.path === "docs/first.md") {
        firstCalls++;
      }
      if (files[0]?.path === "docs/second.md") {
        secondCalls++;
      }
      return {
        sessionKey: "agent:main:main",
        files: files.map(({ path }) => ({
          path,
          status: "unknown" as const,
          retryable: true,
        })),
      };
    });
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const firstLinks = render('<a data-file-path="docs/first.md">first</a>');

    await checkFileLinkAvailability(state, workspace, firstLinks);
    expect(firstCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(900);
    const secondAnchor = document.createElement("a");
    secondAnchor.dataset.filePath = "docs/second.md";
    secondAnchor.textContent = "second";
    document.body.append(secondAnchor);
    await checkFileLinkAvailability(state, workspace, [secondAnchor]);
    expect(secondCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();
    expect(firstCalls).toBeGreaterThan(3);
    expect(secondCalls).toBe(3);

    await vi.advanceTimersByTimeAsync(900);
    await flushPromises();
    expect(secondCalls).toBeGreaterThan(3);
  } finally {
    vi.useRealTimers();
  }
});

it("skips the first check when the workspace was retired before the checker ran", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const statFiles = vi.fn(async () => null);
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
  const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

  retireSessionWorkspaceFileLinks(workspace);
  await checkFileLinkAvailability(state, workspace, links);
  expect(statFiles).not.toHaveBeenCalled();
});

it("retires scheduled rechecks when the workspace is retired", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => ({
      sessionKey: "agent:main:main",
      files: files.map(({ path }) => ({
        path,
        status: "unknown" as const,
        retryable: true,
      })),
    }));
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

    await checkFileLinkAvailability(state, workspace, links);
    expect(statFiles).toHaveBeenCalledTimes(3);

    retireSessionWorkspaceFileLinks(workspace);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("drops answers from a retired workspace", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const links = render('<a data-file-path="docs/deleted.md">deleted</a>');
  let settleOld: ((result: SessionWorkspaceStatResult) => void) | undefined;
  const statFiles = vi.fn(
    async () =>
      new Promise<SessionWorkspaceStatResult>((resolve) => {
        settleOld = resolve;
      }),
  );
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;

  const pending = checkFileLinkAvailability(state, workspace, links);
  expect(settleOld).toBeDefined();
  retireSessionWorkspaceFileLinks(workspace);
  settleOld!({
    sessionKey: "agent:main:main",
    files: [{ path: "docs/deleted.md", status: "missing" }],
  });
  await pending;
  expect(document.body.getElementsByTagName("a")).toHaveLength(1);
});

it("keeps active checks when only the Files search timer is cleared", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
      if (statFiles.mock.calls.length <= 3) {
        return {
          sessionKey: "agent:main:main",
          files: files.map(({ path }) => ({
            path,
            status: "unknown" as const,
            retryable: true,
          })),
        };
      }
      return missingFor(["docs/deleted.md"])(files);
    });
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

    await checkFileLinkAvailability(state, workspace, links);
    expect(statFiles).toHaveBeenCalledTimes(3);

    clearWorkspaceTimer(workspace);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(statFiles).toHaveBeenCalledTimes(4);
    expect(document.body.innerHTML).toContain(
      '<span data-file-path="docs/deleted.md">deleted</span>',
    );
  } finally {
    vi.useRealTimers();
  }
});

it("resets the transient retry count when an in-flight check returns no result", async () => {
  const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
  const statFiles = vi.fn(async (_key: string, files: { path: string }[]) => {
    const call = statFiles.mock.calls.length;
    if (call === 1 || call === 3 || call === 4) {
      return {
        sessionKey: "agent:main:main",
        files: files.map(({ path }) => ({
          path,
          status: "unknown" as const,
          retryable: true,
        })),
      };
    }
    if (call === 2) {
      return null;
    }
    return missingFor(["docs/deleted.md"])(files);
  });
  const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
  const links = render('<a data-file-path="docs/deleted.md">deleted</a>');

  await checkFileLinkAvailability(state, workspace, links);
  expect(statFiles).toHaveBeenCalledTimes(2);
  expect(document.body.getElementsByTagName("a")).toHaveLength(1);

  await checkFileLinkAvailability(state, workspace, [document.body.getElementsByTagName("a")[0]!]);
  expect(statFiles).toHaveBeenCalledTimes(5);
  expect(document.body.innerHTML).toContain(
    '<span data-file-path="docs/deleted.md">deleted</span>',
  );
});

it("turns a later missing link into text even when earlier probes exhaust every budget", async () => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const statFiles = vi.fn(async (sessionKey: string, files: { path: string }[]) => {
      let expired = false;
      return {
        sessionKey,
        files: files.map(({ path }) => {
          expired ||= path.startsWith("slow/");
          return expired
            ? { path, status: "unknown" as const, retryable: true }
            : { path, status: "missing" as const };
        }),
      };
    });
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const links = render(
      '<a data-file-path="slow/a">a</a><a data-file-path="slow/b">b</a>' +
        '<a data-file-path="docs/deleted.md">deleted</a>',
    );

    await checkFileLinkAvailability(state, workspace, links);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(document.querySelector("span")?.textContent).toBe("deleted");
    expect([...document.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["a", "b"]);
    expect(statFiles).toHaveBeenCalledTimes(10);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["an unanchored slow link the Gateway always probes first", 1, "old"],
  ["more slow links than there are shared attempts", 12, undefined],
])("gives a missing link its own turn behind %s", async (_label, slowCount, messageEntryId) => {
  vi.useFakeTimers();
  try {
    const workspace = { sessionKey: "agent:main:main", agentId: "main" } as SessionWorkspaceState;
    const statFiles = vi.fn(
      async (sessionKey: string, files: { path: string; messageEntryId?: string }[]) => {
        const probeOrder = [
          ...files.filter((file) => !file.messageEntryId),
          ...files.filter((file) => file.messageEntryId),
        ];
        const firstSlow = probeOrder.findIndex(({ path }) => path.startsWith("slow/"));
        return {
          sessionKey,
          files: files.map((file) =>
            firstSlow >= 0 && probeOrder.indexOf(file) >= firstSlow
              ? { path: file.path, status: "unknown" as const, retryable: true }
              : { path: file.path, status: "missing" as const },
          ),
        };
      },
    );
    const state = { sessions: { statFiles } } as unknown as SessionWorkspaceHost;
    const links = render(
      Array.from({ length: slowCount }, (_, i) => `<a data-file-path="slow/${i}">slow</a>`).join(
        "",
      ) + '<a data-file-path="./docs/deleted.md">deleted</a>',
    );
    if (messageEntryId) {
      links.at(-1)!.dataset.fileEntryId = messageEntryId;
    }

    await checkFileLinkAvailability(state, workspace, links);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(document.querySelector("span")?.textContent).toBe("deleted");
    expect(document.querySelectorAll("a")).toHaveLength(slowCount);
    expect(statFiles).toHaveBeenCalledTimes(8 + slowCount + 1);
  } finally {
    vi.useRealTimers();
  }
});
