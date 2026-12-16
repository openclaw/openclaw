import { createEffect, flush } from "solid-js";
/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-session-presentation.test/"} */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import type { SessionState } from "../../lib/sessions/session-capability.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { chatSessionPresentationTitle } from "./chat-pane-session-presentation.ts";
import { createTestChatPane, nativeHistoryMessage } from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import { resolveSessionDiffSidebarContent } from "./components/chat-session-workspace.ts";
import { observeChatCache } from "./session-message-cache.ts";
import { subscribeSnapshotInvalidation } from "./session-snapshot-invalidation-events.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const listeners = new Set<(state: SessionState) => void>();
  const sessions = createSessionCapabilityFixture({
    state: { agentId: "main" },
    presentation: { result: null, agentId: "main" },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
  let current = sessions.state;
  Object.defineProperty(sessions, "state", { get: () => current });
  const pane = createTestChatPane({ client: createGatewayBrowserClientFixture(), sessions });
  pane.state.chatMessages = [nativeHistoryMessage(1)];
  const selected: GatewaySessionRow = {
    key: pane.state.sessionKey,
    kind: "direct",
    updatedAt: 1,
    label: "Selected",
    spawnedBy: "agent:main:parent",
  };
  const parent: GatewaySessionRow = { key: "agent:main:parent", kind: "direct", label: "Parent" };
  const foreign: GatewaySessionRow = { key: "agent:main:foreign", kind: "direct", label: "Other" };
  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi.fn((callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("requestAnimationFrame", requestFrame);
  const publication: SessionState = {
    ...current,
    result: sessionsResult([selected, parent, foreign], 1),
  };
  const publish = (
    next: SessionState,
    presentation: Pick<SessionState, "result" | "agentId"> = next,
  ) => {
    current = next;
    Object.assign(sessions.presentation, presentation);
    pane.pane.applySessionsState(next);
    listeners.forEach((listener) => listener(next));
    for (const callback of frames.splice(0)) {
      callback(0);
    }
    flush();
  };
  publish(publication);
  const rendered = vi.fn();
  const view = mountSolid(() => {
    createEffect(() => [pane.state.sessionsResult], rendered);
    return null;
  });
  flush();
  rendered.mockClear();
  return { ...pane, publication, selected, parent, foreign, rendered, publish, view, listeners };
}

const presentationChanges: Record<
  string,
  (f: ReturnType<typeof fixture>, next: SessionState) => void
> = {
  selected: (f, next) => (next.result!.sessions[0] = { ...f.selected, label: "Renamed" }),
  parent: (f, next) => (next.result!.sessions[1] = { ...f.parent, label: "Renamed parent" }),
  defaults: (_f, next) => (next.result!.defaults.contextTokens = 200_000),
  owners: (_f, next) => (next.result!.owners = [{ type: "human", id: "riley", label: "Riley" }]),
  "model override": (f, next) =>
    (next.modelOverrides = { [f.state.sessionKey]: "openai/gpt-5.6-sol" }),
  "default model override": (f, next) => (next.modelOverrides = { [f.state.sessionKey]: null }),
  "model patch pending": (f) =>
    vi.spyOn(f.state.sessions, "isModelPatchPending").mockReturnValue(true),
  "thinking claim": (f) => vi.spyOn(f.state.sessions, "think").mockReturnValue("high"),
  "archive pending": (f) => f.state.sessions.beginArchive(f.state.sessionKey, undefined),
  groups: (_f, next) => (next.groups = ["Project"]),
  "discovered group": (f, next) =>
    (next.result!.sessions[2] = { ...f.foreign, category: "Project" }),
  loading: (_f, next) => (next.loading = true),
  error: (_f, next) => (next.error = "Refresh failed"),
  removed: (f, next) => (next.result!.sessions = [f.parent, f.foreign]),
};

describe("chat pane session presentation", () => {
  it.each(["diff", "other"] as const)(
    "retires the pending diff across removal with %s selected",
    async (selection) => {
      const { state, selected } = fixture();
      const totals = { sessionKey: selected.key, files: [], additions: 3, deletions: 0 };
      const pending = createDeferred<typeof totals>();
      const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(totals);
      state.client = createGatewayBrowserClientFixture({ request });
      state.hello = gatewayHelloForMethods(["sessions.diff"], ["operator.read"]);
      const ready = {
        ...selected,
        workspaceReadDisabledReason: null,
        worktreeState: "ready" as const,
      };
      state.sessionsResult = sessionsResult([ready]);
      const before = resolveSessionDiffSidebarContent(state);
      if (before?.kind !== "session-diff") {
        throw new Error("Expected a readable checkout");
      }
      const other = { kind: "unavailable", message: "Another panel selection" } as const;
      state.sidebarContent = selection === "diff" ? before : other;
      const scope = { scope: "uncommitted" } as const;
      const oldSummary = before.load(scope, { summaryOnly: true });
      state.sessionsResult = sessionsResult(
        [
          {
            ...ready,
            worktreeState: "removed-fresh",
            workspaceReadDisabledReason: "Read restricted",
          },
        ],
        2,
      );
      state.sessionsResult = sessionsResult([ready], 3);

      expect(state.sidebarContent).toBe(selection === "diff" ? null : other);
      const restored = resolveSessionDiffSidebarContent(state);
      if (restored?.kind !== "session-diff") {
        throw new Error("Expected a restored checkout");
      }
      await expect(before.load(scope)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
      const freshSummary = restored.load(scope, { summaryOnly: true });
      pending.resolve({ ...totals, additions: 99 });
      await Promise.all([oldSummary, freshSummary]);
      expect(restored.uncommitted?.additions).toBe(3);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("leaves deletion retirement to the shell across repeated roster publications", () => {
    const f = fixture();
    const store = new SessionSnapshotStore(f.state.chatMessagesBySession);
    store.connect();
    observeChatCache(f.state.chatMessagesBySession, store);
    const invalidations: string[] = [];
    const stop = subscribeSnapshotInvalidation(({ sessionKey }) => {
      if (sessionKey) {
        invalidations.push(sessionKey);
      }
    });
    onTestFinished(async () => {
      stop();
      store.disconnect();
      await store.whenIdle();
    });
    const next = {
      ...f.publication,
      deletedSessions: [{ key: f.foreign.key, retireBeforeRevision: 1 }],
    };
    for (let index = 0; index < 20; index += 1) {
      f.publish({ ...next });
    }
    expect(invalidations).toEqual([]);
  });
  it("uses create metadata only until the title owner has a session row", () => {
    const f = fixture();
    Object.assign(f.state.sessions.presentation, { result: null });
    expect(chatSessionPresentationTitle(f.state, undefined, "", false, "")).toBe("");
    expect(chatSessionPresentationTitle(f.state, undefined, "", true, "Created title")).toBe(
      "Created title",
    );
    const canonical = { ...f.selected, label: "Renamed after creation" };
    Object.assign(f.state.sessions.presentation, { result: sessionsResult([canonical], 2) });
    expect(chatSessionPresentationTitle(f.state, undefined, "", false, "Created title")).toBe(
      canonical.label,
    );
    Object.assign(f.state.sessions.presentation, { result: null });
    expect(
      chatSessionPresentationTitle(
        f.state,
        { ...f.selected, label: undefined, derivedTitle: "Derived title" },
        "",
        false,
        "Created title",
      ),
    ).toBe("Derived title");
    expect(
      chatSessionPresentationTitle(
        undefined,
        { key: "agent:main:main", kind: "direct" },
        "",
        false,
        "Created title",
      ),
    ).toBe("Main session");
  });
  it.each(Object.entries(presentationChanges))(
    "redraws when the visible %s presentation changes",
    (_change, change) => {
      const f = fixture();
      const result = sessionsResult([f.selected, f.parent, f.foreign], 2);
      const next: SessionState = { ...f.publication, result };
      change(f, next);
      f.publish(next);
      expect(f.rendered).toHaveBeenCalledOnce();
    },
  );

  it("redraws pending model settlement without a row or override change", () => {
    const f = fixture();
    const pending = vi.spyOn(f.state.sessions, "isModelPatchPending").mockReturnValue(true);
    f.publish(f.publication);
    expect(f.rendered).toHaveBeenCalledOnce();
    f.rendered.mockClear();
    pending.mockReturnValue(false);
    f.publish(f.publication);
    expect(f.rendered).toHaveBeenCalledOnce();
  });

  it("redraws accepted roster title changes while the selected descriptor stays unchanged", () => {
    const f = fixture();
    const presentation = {
      agentId: "main",
      result: sessionsResult([{ ...f.selected, label: "Accepted roster title" }], 2),
    };
    f.publish(f.publication, presentation);
    expect(f.rendered).toHaveBeenCalledOnce();
    f.rendered.mockClear();
    f.publish(f.publication, presentation);
    expect(f.rendered).not.toHaveBeenCalled();
  });

  it.each(["transcript", "welcome", "approval"] as const)(
    "redraws foreign roster updates only when visible in the %s",
    (surface) => {
      const f = fixture();
      if (surface === "welcome") {
        f.state.chatMessages = [];
      } else if (surface === "approval") {
        f.state.chatSessionApprovalQueue = [
          {
            id: "approval",
            kind: "exec",
            request: { command: "echo test", sessionKey: f.state.sessionKey },
            sourceSessionKey: f.foreign.key,
            createdAtMs: 1,
            expiresAtMs: 10_000,
          },
        ];
      }
      f.publish(f.publication);
      f.rendered.mockClear();
      const result = sessionsResult(
        [f.selected, f.parent, { ...f.foreign, label: "Changed", updatedAt: 2 }],
        2,
      );
      f.publish({ ...f.publication, result });
      expect(f.state.sessionsResult).toBe(result);
      expect(f.rendered).toHaveBeenCalledTimes(surface === "transcript" ? 0 : 1);
    },
  );

  it("publishes direct row replacements and releases the owner subscription", () => {
    const f = fixture();
    const result = sessionsResult([{ ...f.selected, label: "Observed row" }, f.parent], 2);
    f.state.sessionsResult = result;
    expect(f.state.sessionsResult).toBe(result);
    flush();
    expect(f.rendered).toHaveBeenCalledOnce();
    f.view.unmount();
    expect(f.listeners.size).toBe(0);
    f.rendered.mockClear();
    f.state.sessionsResult = sessionsResult([f.selected], 3);
    flush();
    expect(f.rendered).not.toHaveBeenCalled();
  });

  it("publishes selected row mutations from the owner's same-object notification", () => {
    const f = fixture();
    const result = f.publication.result!;
    f.selected.label = "Updated in place";
    f.publish(f.publication);
    expect(f.state.sessionsResult).toBe(result);
    expect(f.rendered).toHaveBeenCalledOnce();
  });
});
