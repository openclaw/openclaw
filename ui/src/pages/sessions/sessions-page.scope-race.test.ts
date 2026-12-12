/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { SESSION_DRAG_MIME } from "../../lib/sessions/drag.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import type { SessionDeleteTarget } from "../../lib/sessions/session-capability.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { selectMenuValue } from "../../test-helpers/session-menu.ts";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createContext,
  createGateway,
  createLiveSessionContext,
  createManagedSessions,
  createRenderedPage,
  createSessions,
  liveSessions,
  openRowMenu,
  selectRows,
  sessionRow,
  withNotifyingAgentSelection,
} from "./sessions-page.test-support.ts";

vi.mock("../../components/confirm-dialog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/confirm-dialog.ts")>()),
  showConfirmDialog: vi.fn(),
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(showConfirmDialog).mockReset();
  vi.restoreAllMocks();
});

async function setupArchivedPage(
  sessions: SessionCapability,
  linkedSessionKey: string | null = null,
) {
  const { gateway } = createGateway({} as GatewayBrowserClient);
  const { context, changeScope } = withNotifyingAgentSelection(
    createContext(gateway, sessions),
    "writer",
  );
  const page = await createRenderedPage(
    context,
    sessionsResult([archivedRow("agent:writer:old-1")], 1),
    "archived",
    linkedSessionKey,
  );
  return { page, context, changeScope };
}

const writerKeys = ["agent:writer:old-1", "agent:writer:old-2"];
const archivedRow = (key: string): GatewaySessionRow => ({ key, kind: "direct", archived: true });
const deleted = (keys: string[] = []) => ({ deleted: keys, errors: [], preservedWorktrees: [] });
const archivedWriterRows = () => ({
  ...sessionsResult(writerKeys.map(archivedRow), 1),
  totalCount: writerKeys.length,
});

describe("sessions page agent-scope retirement", () => {
  it.each([true, false])("ignores retired placement outcomes (fails=%s)", async (fails) => {
    const row = sessionRow("global", {
      key: "global",
      agentId: "writer",
      placement: {
        ...createActiveSessionPlacement({ environmentId: "worker:writer", activeOwnerEpoch: 7 }),
        state: "draining",
        generation: 2,
      },
      placementMove: {
        target: { kind: "gateway" },
        updatedAtMs: 2,
        error: "Sync failed",
        retry: {
          expected: { generation: 1, environmentId: "worker:writer", ownerEpoch: 7 },
          target: { kind: "gateway" },
        },
      },
    });
    const pending = createDeferred<unknown>();
    const request = vi.fn(async (method: string) =>
      method === "sessions.move" ? pending.promise : { profiles: [] },
    );
    const client = createTestGatewayClient(request);
    const clientRequest = vi.spyOn(client, "request");
    const connection = createGateway(client);
    connection.emit({
      hello: gatewayHelloForMethods(["sessions.move"], ["operator.read", "operator.write"]),
    });
    const reconcileMutation = vi
      .fn<SessionCapability["reconcileMutation"]>()
      .mockResolvedValue({ status: "refreshed" });
    const sessions = createSessions({ reconcileMutation });
    const { context, changeScope } = withNotifyingAgentSelection(
      createContext(connection.gateway, sessions),
      "writer",
    );
    const page = await createRenderedPage(context, sessionsResult([row], 1));
    await vi.waitFor(() => expect(page.loading).toBe(false));
    await selectMenuValue(await openRowMenu(page, row), "move-session");
    await vi.waitFor(() =>
      expect(clientRequest).toHaveBeenCalledWith("sessions.move", {
        key: "global",
        agentId: "writer",
        ...row.placementMove!.retry,
      }),
    );
    const moveIndex = clientRequest.mock.calls.findIndex(([method]) => method === "sessions.move");
    const result = clientRequest.mock.results[moveIndex]!.value;
    changeScope("main");
    changeScope("writer");
    await page.updateComplete;
    await vi.waitFor(() => expect(page.loading).toBe(false));
    page.error = "New foreground error.";
    const failure = new Error("Old placement failed.");
    if (fails) {
      pending.reject(failure);
    } else {
      pending.resolve({ ok: true });
    }
    await Promise.resolve(result).catch(() => undefined);
    await page.updateComplete;
    expect(reconcileMutation).not.toHaveBeenCalled();
    expect(page.textContent).toContain("New foreground error.");
    expect(page.textContent).not.toContain("Old placement failed.");
  });

  it.each(["enumeration", "confirmation"])(
    "retires pending %s after switching away and back",
    async (phase) => {
      const listResponse = createDeferred<SessionsListResult>();
      const confirmation = createDeferred<boolean>();
      const list = vi.fn<SessionCapability["list"]>().mockReturnValue(listResponse.promise);
      const deleteMany = vi.fn(async () => deleted(writerKeys));
      const sessions = createSessions({ list, deleteMany });
      const { page, changeScope } = await setupArchivedPage(sessions);
      vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
      if (phase === "confirmation") {
        listResponse.resolve({ ...archivedWriterRows(), hasMore: false, nextOffset: null });
      }
      const operation = page.deleteAllArchived();
      await vi.waitFor(() =>
        expect(phase === "enumeration" ? list : showConfirmDialog).toHaveBeenCalledOnce(),
      );
      const signal = vi.mocked(showConfirmDialog).mock.calls[0]?.[0].signal;
      if (phase === "confirmation") {
        expect(signal?.aborted).toBe(false);
      }
      changeScope("main");
      changeScope("writer");
      if (phase === "confirmation") {
        expect(signal?.aborted).toBe(true);
        await page.updateComplete;
        await vi.waitFor(() => expect(page.loading).toBe(false));
      }
      listResponse.resolve(archivedWriterRows());
      confirmation.resolve(true);
      await operation;
      if (phase === "enumeration") {
        expect(showConfirmDialog).not.toHaveBeenCalled();
      }
      expect(deleteMany).not.toHaveBeenCalled();
      expect(page.error).toBeNull();
    },
  );

  it("keeps a replacement archive preparation busy when the retired list replies", async () => {
    const first = createDeferred<SessionsListResult>();
    const replacement = createDeferred<SessionsListResult>();
    const list = vi
      .fn<SessionCapability["list"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(replacement.promise);
    const sessions = createSessions({ list });
    const { page, changeScope } = await setupArchivedPage(sessions);
    vi.mocked(showConfirmDialog).mockResolvedValue(false);

    const retired = page.deleteAllArchived();
    changeScope("main");
    await page.updateComplete;
    await vi.waitFor(() => expect(page.loading).toBe(false));
    const current = page.deleteAllArchived();
    expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ agentId: "main" }));

    first.resolve(archivedWriterRows());
    await retired;
    expect(showConfirmDialog).not.toHaveBeenCalled();
    await page.deleteAllArchived();
    expect(list).toHaveBeenCalledTimes(2);

    replacement.resolve(sessionsResult([archivedRow("agent:main:current")], 1));
    await current;
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(sessions.deleteMany).not.toHaveBeenCalled();
  });

  it("retries a failed deep-link delete without letting retired completion release new work", async () => {
    const oldDelete = createDeferred<Awaited<ReturnType<SessionCapability["deleteMany"]>>>();
    const newDelete = createDeferred<Awaited<ReturnType<SessionCapability["deleteMany"]>>>();
    const deleteMany = vi
      .fn<SessionCapability["deleteMany"]>()
      .mockRejectedValueOnce(new Error("Deletion unavailable. Try again."))
      .mockReturnValueOnce(oldDelete.promise)
      .mockReturnValueOnce(newDelete.promise)
      .mockResolvedValue(deleted());
    const sessions = createSessions({ deleteMany });
    const key = "agent:writer:old-1";
    const { page, changeScope } = await setupArchivedPage(sessions, key);
    const query = vi.mocked(sessions.subscribeList).mock.calls.at(-1)?.[0];
    expect(query).toMatchObject({ search: key, agentId: "writer" });
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    await page.deleteSessionFromMenu(archivedRow(key));
    await waitForFast(() => expect(page.textContent).toContain("Deletion unavailable. Try again."));
    const oldRequest = page.deleteSessionFromMenu(archivedRow(key));
    let newRequest: ReturnType<typeof page.deleteSessionFromMenu> | undefined;
    try {
      await vi.waitFor(() => expect(deleteMany).toHaveBeenCalledTimes(2));
      expect(page.error).toBeNull();
      changeScope("main");
      await page.updateComplete;
      await vi.waitFor(() => expect(page.loading).toBe(false));
      expect(vi.mocked(sessions.subscribeList).mock.calls.at(-1)?.[0]).toEqual(query);

      newRequest = page.deleteSessionFromMenu(archivedRow(key));
      await vi.waitFor(() => expect(deleteMany).toHaveBeenCalledTimes(3));
      expect(deleteMany.mock.calls[2]?.[0]).toEqual([
        { key, agentId: undefined, archivedOnly: true },
      ]);

      oldDelete.resolve({
        ...deleted(),
        errors: [{ target: { key }, error: new Error("retired delete error") }],
      });
      await oldRequest;
      expect(page.error).toBeNull();
      changeScope("main");
      await page.deleteSessionFromMenu(archivedRow(key));
      expect(deleteMany).toHaveBeenCalledTimes(3);

      newDelete.resolve(deleted());
      await newRequest;
      await page.deleteSessionFromMenu(archivedRow(key));
      expect(deleteMany).toHaveBeenCalledTimes(4);
    } finally {
      oldDelete.resolve(deleted());
      newDelete.resolve(deleted());
      await Promise.all([oldRequest, newRequest]);
    }
  });
});

describe("session selection across roster refresh", () => {
  it.each([
    "replaced",
    "replacement without IDs during confirmation",
    "removed",
    "retained during confirmation",
  ] as const)(
    "deletes only still-selected session identities after a row is %s",
    async (change) => {
      const missingIds = change === "replacement without IDs during confirmation";
      const retained = change === "retained during confirmation";
      const confirmation = createDeferred<boolean>();
      const rows = Array.from({ length: 27 }, (_, index) =>
        sessionRow(`selection-${index}`, {
          sessionId: index === 0 && missingIds ? undefined : `selected-generation-${index}`,
          updatedAt: 100 - index,
        }),
      );
      const [original, stable] = [rows[0]!, rows[1]!];
      let serverRows = rows;
      let revision = 0;
      const deletedTargets: SessionDeleteTarget[] = [];
      const { context, sessions } = liveSessions<SessionDeleteTarget>({
        "sessions.subscribe": () => ({ subscribed: true }),
        "sessions.list": () =>
          sessionsResult(
            serverRows.filter((row) => !row.archived),
            ++revision,
          ),
        "sessions.delete": (target) => {
          if (!target) {
            throw new Error("Missing delete target");
          }
          deletedTargets.push(target);
          serverRows = serverRows.filter((row) => row.key !== target.key);
          return { deleted: true };
        },
      });
      const subscribe = vi.spyOn(sessions, "subscribeList");
      const page = await createRenderedPage(context, sessionsResult(rows, revision));
      try {
        selectRows(page, original, stable);
        page.querySelector<HTMLButtonElement>(".sessions-select")?.click();
        await page.updateComplete;
        expect(page.selectedSessions.size).toBe(2);
        expect(page.querySelector(".sessions-selection__count")?.textContent).toBe("2 selected");

        vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
        let deletion: ReturnType<typeof page.deleteSelected> | undefined;
        if (missingIds || retained) {
          deletion = page.deleteSelected();
          expect(showConfirmDialog).toHaveBeenCalledOnce();
        }
        if (change === "removed") {
          serverRows = rows.slice(1);
        } else {
          serverRows = [
            {
              ...original,
              label: "Replacement session",
              sessionId: retained
                ? original.sessionId
                : missingIds
                  ? undefined
                  : "replacement-generation",
            },
            ...rows.slice(1),
          ];
        }
        await sessions.refreshList({ ...subscribe.mock.calls[0]![0], force: true });
        await page.updateComplete;
        expect([...page.selectedSessions.keys()]).toEqual(
          retained ? [original.key, stable.key] : [stable.key],
        );
        if (!missingIds && !retained) {
          deletion = page.deleteSelected();
        }
        confirmation.resolve(true);
        await deletion;
        expect(deletedTargets).toMatchObject([
          ...(retained ? [{ key: original.key, expectedSessionId: original.sessionId }] : []),
          { key: stable.key, expectedSessionId: stable.sessionId },
        ]);
      } finally {
        page.remove();
        sessions.dispose();
      }
    },
  );
});

describe("sessions page lifecycle", () => {
  it("presents owner-started refreshes without replacing controls or rows", async () => {
    const target = sessionRow("retained", { sessionId: "retained-generation" });
    const initial = sessionsResult([target], 1);
    const managed = createManagedSessions();
    const context = createContext(createGateway().gateway, managed.sessions);
    const page = await createRenderedPage(context, initial);
    const searchInput = () => page.querySelector<HTMLInputElement>(".sessions-search__input")!;
    const [query] = managed.subscribeList.mock.calls[0]!;
    const input = searchInput();
    const row = page.querySelector(".session-row");
    expect(input).not.toBeNull();
    expect(row).not.toBeNull();
    selectRows(page, target);
    await page.updateComplete;
    const refresh = () => page.querySelector<HTMLButtonElement>(".sessions-toolbar__refresh")!;
    const publish = (loading: boolean, error: string | null = null) =>
      managed.publish(query, { result: initial, agentId: "main", loading, error });

    const failure = "Synthetic background refresh failure";
    for (const [loading, error] of [
      [true, null],
      [false, failure],
      [true, null],
      [false, null],
    ] as const) {
      publish(loading, error);
      await vi.waitFor(() => {
        expect(refresh().disabled).toBe(false);
        expect(searchInput()).toBe(input);
        expect(page.querySelector(".session-row")).toBe(row);
        expect(page.selectedSessions.has(target.key)).toBe(true);
        if (error) {
          expect(page.textContent).toContain(error);
        } else if (!loading) {
          expect(page.querySelector(".sessions-error")).toBeNull();
        }
      });
    }
  });

  it("shows command progress while the session owner holds its follow-up roster read", async () => {
    const target = sessionRow("held-command", { label: "Before edit", category: "Research" });
    const refreshed = createDeferred<ReturnType<typeof sessionsResult>>();
    const readStarted = createDeferred();
    let edited = false;
    const { context, sessions } = createLiveSessionContext(
      createTestGatewayClient((method) => {
        switch (method) {
          case "sessions.list":
            if (edited) {
              readStarted.resolve();
              return refreshed.promise;
            }
            return sessionsResult([target], 1);
          case "sessions.describe":
            return { session: target };
          case "sessions.patch":
            edited = true;
            return { ok: true, path: "", key: target.key, entry: { sessionId: target.sessionId } };
          default:
            throw new Error(`Unexpected request: ${method}`);
        }
      }),
    );
    const page = await createRenderedPage(context, sessionsResult([target], 1), "all");
    const next = sessionsResult([{ ...target, label: "After edit" }], 2);
    onTestFinished(() => localStorage.removeItem("openclaw:sessions:group-by"));
    try {
      page.onGroupByChange("category");
      await page.updateComplete;
      const ungrouped = [...page.querySelectorAll(".session-list__group")].at(-1)!;
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", {
        value: {
          types: [SESSION_DRAG_MIME],
          getData: (type: string) => (type === SESSION_DRAG_MIME ? target.key : ""),
        },
      });
      ungrouped.dispatchEvent(drop);
      await readStarted.promise;
      await waitForFast(() => expect(page.textContent).toContain("Working"));
      refreshed.resolve(next);
      await waitForFast(() => expect(page.textContent).not.toContain("Working"));
      expect(page.querySelector<HTMLButtonElement>(".sessions-toolbar__refresh")?.disabled).toBe(
        false,
      );
      expect(page.textContent).toContain("After edit");
    } finally {
      refreshed.resolve(next);
      page.remove();
      sessions.dispose();
    }
  });
});
