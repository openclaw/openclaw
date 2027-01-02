/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { showInputDialog } from "../../components/input-dialog.tsx";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import type { SessionGroupMutationResult } from "../../lib/sessions/session-capability.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createContext,
  createGateway,
  createRenderedPage,
  createSessions,
  liveSessions,
} from "./sessions-page.test-support.ts";

vi.mock("../../components/confirm-dialog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/confirm-dialog.ts")>()),
  showConfirmDialog: vi.fn(),
}));
vi.mock("../../components/input-dialog.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/input-dialog.tsx")>()),
  showInputDialog: vi.fn(),
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(showConfirmDialog).mockReset();
  vi.mocked(showInputDialog).mockReset();
  vi.restoreAllMocks();
});

describe("sessions page new group", () => {
  const key = "agent:main:move-me";
  const sessionId = "original-session";
  const group = "Client work";
  const row = { key, sessionId, kind: "direct" as const, archived: false };
  const identity = { agentId: undefined, expectedSessionId: sessionId };
  const assignment = [key, { category: group }, identity];
  async function mount(groupsCreate: () => Promise<SessionGroupMutationResult>) {
    const sessions = createSessions({
      groupsCreate: vi.fn(groupsCreate),
      patch: vi.fn(async () => ({ ok: true as const, key, path: "", entry: { sessionId } })),
    });
    const connection = createGateway();
    connection.emit({
      hello: gatewayHelloForMethods(
        ["sessions.groups.create", "sessions.patch"],
        ["operator.read", "operator.write"],
      ),
    });
    const page = await createRenderedPage(
      createContext(connection.gateway, sessions),
      sessionsResult([row], 1),
    );
    const messages: Array<string | null | undefined> = [];
    vi.mocked(showInputDialog).mockImplementation(async (options) => {
      messages.push(await options.submit?.(group));
      return group;
    });
    return { page, sessions, connection, messages };
  }

  it("keeps the live dialog abortable when a second open overlaps it", async () => {
    const { page, sessions } = await mount(async () => "completed");
    const signals: Array<AbortSignal | undefined> = [];
    vi.mocked(showInputDialog).mockImplementation(async (options) => {
      signals.push(options.signal);
      await new Promise<void>((resolve) => {
        options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return null;
    });
    const first = page.requestNewCategory(key);
    await waitForFast(() => expect(signals).toHaveLength(1));
    const second = page.requestNewCategory(key);
    await waitForFast(() => expect(signals).toHaveLength(2));
    page.remove();
    await Promise.all([first, second]);
    expect(signals[0]?.aborted).toBe(true);
    expect(sessions.groupsCreate).not.toHaveBeenCalled();
  });

  it("rejects a stale catalog write and lets the operator resubmit on the new connection", async () => {
    const pending = createDeferred<SessionGroupMutationResult>();
    const groupsCreate = vi
      .fn<() => Promise<SessionGroupMutationResult>>()
      .mockResolvedValue("completed")
      .mockReturnValueOnce(pending.promise);
    const { connection, page, sessions, messages } = await mount(groupsCreate);
    const created = page.requestNewCategory(key);
    await waitForFast(() => expect(sessions.groupsCreate).toHaveBeenCalledOnce());
    connection.emit({ client: createTestGatewayClient(async () => ({ profiles: [] })) });
    pending.resolve("completed");
    await created;
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(messages).toEqual(["The connection changed before the group was saved. Try again."]);
    page.result = sessionsResult([row], 1);
    await page.requestNewCategory(key);
    expect(messages[1]).toBeNull();
    expect(sessions.patch).toHaveBeenCalledExactlyOnceWith(...assignment);
  });

  it("lets the Gateway reject a replaced row using the captured identity", async () => {
    const pending = createDeferred<SessionGroupMutationResult>();
    const { page, sessions, messages } = await mount(() => pending.promise);
    const failure = `Session ${key} changed before patch. Retry.`;
    vi.mocked(sessions.patch).mockImplementation(async (_key, _patch, options) => {
      if (options?.expectedSessionId !== "replacement-session") {
        throw new Error(failure);
      }
      return { ok: true, key, path: "", entry: { sessionId: "replacement-session" } };
    });
    const created = page.requestNewCategory(key);
    page.result = sessionsResult([{ ...row, sessionId: "replacement-session" }], 2);
    await waitForFast(() => expect(sessions.groupsCreate).toHaveBeenCalledWith(group));
    expect(sessions.patch).not.toHaveBeenCalled();
    pending.resolve("completed");
    await created;
    expect(sessions.patch).toHaveBeenCalledExactlyOnceWith(...assignment);
    expect(vi.mocked(sessions.patch).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(sessions.groupsCreate).mock.invocationCallOrder[0]!,
    );
    expect(messages).toEqual([failure]);
  });

  it("keeps both empty groups when two pages create from the same catalog", async () => {
    let names: string[] = [];
    const catalog = () => ({ groups: names.map((name, position) => ({ name, position })) });
    const mountTab = async () => {
      const { sessions, context } = liveSessions<{ name?: string; names?: string[] }>({
        "sessions.list": () => sessionsResult([], 1),
        "sessions.subscribe": () => ({ subscribed: true }),
        "sessions.groups.list": catalog,
        "sessions.groups.create": (params) => {
          if (!params?.name) {
            throw new Error("expected a group name");
          }
          names = [...new Set([...names, params.name])];
          return catalog();
        },
        "sessions.groups.put": (params) => {
          if (!params?.names) {
            throw new Error("expected a replacement catalog");
          }
          names = params.names;
          return catalog();
        },
      });
      await sessions.groupsLoad();
      expect(sessions.state.groups).toEqual([]);
      return createRenderedPage(context, sessionsResult([], 1));
    };

    const [first, second] = await Promise.all([mountTab(), mountTab()]);
    expect(
      await Promise.all([first.rememberCustomGroup("Alpha"), second.rememberCustomGroup("Beta")]),
    ).toEqual(["completed", "completed"]);
    expect(names.toSorted()).toEqual(["Alpha", "Beta"]);
  });

  it("creates an empty group without assigning a row", async () => {
    const { page, sessions, messages } = await mount(async () => "completed");
    await page.requestNewCategory();
    expect(sessions.groupsCreate).toHaveBeenCalledWith(group);
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(messages).toEqual([null]);
  });

  it("does not assign when the catalog write fails", async () => {
    const { page, sessions, messages } = await mount(async () => {
      throw new Error("Group name rejected");
    });
    await page.requestNewCategory(key);
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(messages).toEqual(["Group name rejected"]);
    await page.updateComplete;
    const alert = page.querySelector('[role="alert"]');
    expect(alert?.classList.contains("sessions-error")).toBe(true);
    expect(alert?.textContent).toContain("Group name rejected");
  });

  it.each(["failure", "retirement"])(
    "does not assign a dropped row after catalog %s",
    async (outcome) => {
      const catalog = createDeferred<SessionGroupMutationResult>();
      const { page, sessions, connection } = await mount(() => catalog.promise);
      const operation = page.onAssignCategory(key, group);
      await waitForFast(() => expect(sessions.groupsCreate).toHaveBeenCalledWith(group));
      if (outcome === "retirement") {
        connection.emit({ client: createTestGatewayClient(async () => ({ profiles: [] })) });
        catalog.resolve("completed");
      } else {
        catalog.reject(new Error("Group name rejected"));
      }
      await operation;
      expect(sessions.patch).not.toHaveBeenCalled();
    },
  );

  it("keeps the saved thread when a grouped row changes or leaves its group", async () => {
    const { page, sessions } = await mount(async () => "completed");
    const child = { ...row, sidebarParentKey: "agent:main:thread" };
    page.result = sessionsResult([{ ...child, category: "Planning" }], 1);
    await page.onAssignCategory(key, null);
    await page.onAssignCategory(key, group);
    await page.requestNewCategory(key);
    page.result = sessionsResult([child], 2);
    await page.onAssignCategory(key, group);
    page.result = sessionsResult(
      [{ ...row, category: "Planning", parentSessionKey: "agent:main:thread" }],
      3,
    );
    await page.onAssignCategory(key, null);
    expect(vi.mocked(sessions.patch).mock.calls.map(([, patch]) => patch)).toEqual([
      { category: null },
      { category: group },
      { category: group },
      expect.objectContaining({ category: group, sidebarRoot: true }),
      expect.objectContaining({ category: null, sidebarRoot: true }),
    ]);
  });

  it("requires a refresh before starting an unbound move", async () => {
    const { page, sessions } = await mount(async () => "completed");
    page.result = sessionsResult([{ key, kind: "direct" }], 1);
    await page.requestNewCategory(key);
    expect(showInputDialog).not.toHaveBeenCalled();
    expect(sessions.groupsCreate).not.toHaveBeenCalled();
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(page.error).toBe("Refresh");
  });
});
