import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorktreeRecord } from "../../../../packages/gateway-protocol/src/index.js";
import { WORKTREE_SESSION_OWNER_BATCH_SIZE } from "../../../../packages/gateway-protocol/src/worktree-session-owner-limit.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { formatCompactMs } from "../../lib/format.ts";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { WorktreesModel } from "./worktrees-model.ts";
import { renderWorktreesView } from "./worktrees-page.tsx";

// mock-isolation: Replace the imperative dialog so confirmations remain deterministic.
vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog: vi.fn() }));

type Request = ReturnType<typeof vi.fn>;
type ModelState = Parameters<WorktreesModel["update"]>[0];

function worktree(id = "worktree-1", overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    id,
    name: id,
    repoFingerprint: "0123456789abcdef",
    repoRoot: "/tmp/repo",
    path: `/tmp/repo/.worktrees/${id}`,
    branch: "main",
    baseRef: "main",
    ownerKind: "manual",
    createdAt: 1,
    lastActiveAt: 1,
    ...overrides,
  };
}

function gatewayWithSnapshot(client: GatewayBrowserClient | null, connected: boolean) {
  const snapshot: ApplicationGatewaySnapshot = createApplicationGatewaySnapshot({
    client,
    phase: connected ? "connected" : "stopped",
    sessionKey: "main",
  });
  return {
    snapshot,
    subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined,
  } as unknown as ApplicationContext["gateway"];
}

function requestGateway(request: Request) {
  return gatewayWithSnapshot({ request } as unknown as GatewayBrowserClient, true);
}

function pendingRequest(method: string, promise: Promise<unknown>) {
  return vi.fn((name: string) => (name === method ? promise : Promise.resolve({ worktrees: [] })));
}

function listRequest(records: WorktreeRecord[] = []) {
  return vi.fn(async (method: string) =>
    method === "worktrees.list" ? { worktrees: records } : {},
  );
}

function mutableGateway(request: Request) {
  const snapshot = requestGateway(request).snapshot;
  const { gateway, publish } = createApplicationGateway(snapshot);
  return {
    emit(connected: boolean) {
      snapshot.phase = connected ? "connected" : "stopped";
      publish(snapshot);
    },
    setScopes(scopes: string[], methods = ["worktrees.list", "worktrees.create"]) {
      snapshot.hello = {
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes },
        features: { methods },
      } as ApplicationGatewaySnapshot["hello"];
      publish(snapshot);
    },
    gateway,
  };
}

function contextWithGateway(gateway: ApplicationContext["gateway"]): ApplicationContext {
  return {
    basePath: "",
    agents: { state: { agentsList: null } },
    agentSelection: { state: { selectedId: "main" } },
    gateway,
    navigate: vi.fn(),
    preload: vi.fn(async () => undefined),
    sessions: { state: { result: null } },
  } as unknown as ApplicationContext;
}

function createWorktreesPage(request?: Request, initial: ModelState = {}) {
  const [context, setContext] = createSignal(
    contextWithGateway(request ? requestGateway(request) : gatewayWithSnapshot(null, false)),
  );
  let publish: (() => void) | undefined;
  const model = new WorktreesModel(context, () => publish?.());
  model.update(initial);
  const element = document.createElement("div");
  let dispose: (() => void) | undefined;
  const page = {
    model,
    context,
    element,
    setGateway(gateway: ApplicationContext["gateway"]) {
      setContext(contextWithGateway(gateway));
    },
    query: element.querySelector.bind(element),
    deleteButton(name = "worktree-1") {
      return element.querySelector<HTMLButtonElement>(`button[aria-label="Delete: ${name}"]`)!;
    },
    repository() {
      return element.querySelector(".session-row__fact:not(.session-row__fact--mono)");
    },
    button(label: string) {
      return [...element.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === label,
      )!;
    },
    draftControls: () => [
      ...element.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        'input.settings-input[type="text"], button#worktrees-create-repo, button#worktrees-base-ref',
      ),
    ],
    async ready() {
      page.mount();
      await waitForSolid(() => expect(model.listLoaded).toBe(true));
      await waitForSolid(() => expect(model.loading).toBe(false));
      return page;
    },
    mount() {
      flush();
      document.body.append(element);
      dispose = mountSolid(
        () => {
          const { view } = projectCallbackOwner(
            (notify) => {
              publish = notify;
              return model;
            },
            (owner) => owner,
          );
          return renderWorktreesView(model, view.read);
        },
        { container: element },
      ).unmount;
      return page;
    },
    unmount() {
      dispose?.();
      dispose = undefined;
      element.remove();
    },
  };
  return page;
}

function expectDisabled(page: ReturnType<typeof createWorktreesPage>, labels: string[]) {
  for (const label of labels) {
    expect(page.button(label).disabled, label).toBe(true);
  }
}

function mutablePage(request: Request, initial?: ModelState) {
  const source = mutableGateway(request);
  const page = createWorktreesPage(undefined, initial);
  page.setGateway(source.gateway);
  return { source, page };
}

function settle() {
  flush();
  return Promise.resolve();
}

async function selectReferenceOption(label: string) {
  let option: HTMLElement | undefined;
  await waitForSolid(() => {
    option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (node) => node.textContent?.trim() === label,
    );
    expect(option).toBeDefined();
  });
  option!.click();
}

function waitForRead(request: Request, method = "worktrees.list", params: object = {}) {
  return waitForCall(
    request,
    method,
    params,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
}

function waitForCall(request: Request, ...args: unknown[]) {
  return waitForSolid(() => expect(request).toHaveBeenCalledWith(...args));
}

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.mocked(showConfirmDialog).mockReset();
  vi.restoreAllMocks();
});

describe("WorktreesPage lifecycle", () => {
  it("exposes the full branch name as the branch hover title", async () => {
    const branch = "worktree/release-cleanup-and-compatibility-review";
    const page = await createWorktreesPage(listRequest([worktree("cleanup", { branch })])).ready();

    expect(page.query(`[title="${branch}"]`)?.textContent).toBe(branch);
  });

  it("groups active and restorable worktrees under counted headings", async () => {
    const page = await createWorktreesPage(
      listRequest([
        worktree("recent", { lastActiveAt: 3 }),
        worktree("removed", { removedAt: 4 }),
        worktree("older", { lastActiveAt: 2 }),
      ]),
    ).ready();

    const groups = [...page.element.querySelectorAll(".session-list__group")].map((group) => [
      group.querySelector(".session-list__heading")?.textContent,
      [...group.querySelectorAll(".worktree-row__name")].map((name) => name.getAttribute("title")),
    ]);
    expect(groups).toEqual([
      ["Active2", ["recent", "older"]],
      ["Restorable1", ["removed"]],
    ]);
  });

  it("expands and shortens active labels as a restorable repository comes and goes", async () => {
    const active = worktree("active", { repoRoot: "/repos/one/project" });
    const removed = worktree("removed", {
      repoRoot: "C:\\repos\\two\\project",
      removedAt: 4,
      snapshotRef: "refs/openclaw/snapshots/removed",
    });
    const request = listRequest([active]);
    const page = await createWorktreesPage(request).ready();
    const labels = () =>
      [...page.element.querySelectorAll(".session-row__fact:not(.session-row__fact--mono)")].map(
        (fact) => fact.textContent,
      );
    expect(labels()).toEqual(["project"]);
    request.mockResolvedValueOnce({ worktrees: [removed, active] });
    await page.model.load();
    await waitForSolid(() => expect(labels()).toEqual(["one/project", "two/project"]));
    await page.model.load();
    await waitForSolid(() => expect(labels()).toEqual(["project"]));
  });

  it("deduplicates raw roots and preserves ambiguous originals regardless of order", async () => {
    const cases = [
      ["/project/", "/project/"],
      ["\\\\server\\share//project/", "share/project"],
      ["C:\\other\\project", "other/project"],
      ["/tmp//same/", "/tmp//same/"],
      ["tmp\\same", "tmp\\same"],
      ["///", "///"],
      ["/tmp/unique", "unique"],
      ["/tmp/unique", "unique"],
    ] as const;
    const records = cases.map(([repoRoot], i) => worktree(`row-${i}`, { repoRoot }));
    const request = listRequest(records);
    const page = await createWorktreesPage(request).ready();
    const expectLabels = (prefix: string) => {
      for (const [i, [root, label]] of cases.entries()) {
        const name = page.query(`.worktree-row__name[title="${prefix}-${i}"]`);
        const row = name?.closest(".worktree-row");
        const fact = row?.querySelector(".session-row__fact:not(.session-row__fact--mono)");
        expect(fact?.getAttribute("title")).toBe(root);
        expect(fact?.textContent).toBe(label);
      }
    };
    expectLabels("row");
    const next = cases.map(([repoRoot], i) => worktree(`next-${i}`, { repoRoot }));
    request.mockResolvedValueOnce({ worktrees: next.toReversed() });
    await page.model.load();
    await waitForSolid(() => expectLabels("next"));
  });

  it("reuses a held row and resolves distinct off-roster owners in bounded batches", async () => {
    const held = "agent:main:existing-owner";
    const misses = Array.from(
      { length: WORKTREE_SESSION_OWNER_BATCH_SIZE + 1 },
      (_, index) => "agent:main:off-roster-" + index,
    );
    const records = [held, ...misses, misses[0]!].map((ownerId, index) =>
      worktree("checkout-" + index, { ownerKind: "session", ownerId }),
    );
    const request = vi.fn(async (method: string, params: { keys?: string[] }) => {
      if (method === "worktrees.list") {
        return { worktrees: records };
      }
      return {
        sessions: (params.keys ?? []).map((key) => ({
          requestedKey: key,
          key,
          agentId: "main",
          displayName: "Owner " + key,
        })),
      };
    });
    const page = createWorktreesPage(request);
    const readUnrelatedKey = vi.fn((index: number) => "agent:main:unrelated-" + index);
    const roster = [
      ...Array.from({ length: 200 }, (_, index) => ({
        get key() {
          return readUnrelatedKey(index);
        },
      })),
      { key: held, displayName: "Held owner", boardFace: "dashboard" },
    ];
    Object.defineProperty(page.context().sessions.state, "result", { value: { sessions: roster } });
    await page.ready();
    await waitForSolid(() => expect(page.model.ownerSessions.size).toBe(misses.length + 1));
    expect(request.mock.calls).toEqual([
      ["worktrees.list", {}, expect.anything()],
      ["worktrees.sessionOwners", { keys: misses.slice(0, -1) }, expect.anything()],
      ["worktrees.sessionOwners", { keys: misses.slice(-1) }, expect.anything()],
    ]);
    expect(readUnrelatedKey).toHaveBeenCalledTimes(200);
    expect(page.query('a[title="Held owner"]')?.getAttribute("href")).toContain("/dashboard/");
  });

  it("keeps the owner link stable until the refreshed lookup settles", async () => {
    const ownerId = "agent:main:dashboard:off-roster-owner";
    const owned = worktree("checkout", { ownerKind: "session", ownerId });
    const lookup = deferred<{ sessions: [] }>();
    const owner = {
      requestedKey: ownerId,
      key: ownerId,
      agentId: "main",
      displayName: "Existing owner",
      boardFace: "dashboard",
    };
    let ownerReads = 0;
    const request = vi.fn(async (method: string) =>
      method === "worktrees.list"
        ? { worktrees: [owned] }
        : ++ownerReads === 1
          ? { sessions: [owner] }
          : lookup.promise,
    );
    const page = createWorktreesPage(request);
    await page.ready();
    const namedLink = await waitForSolid(() => {
      const link = page.query('a[title="Existing owner"]');
      expect(link?.getAttribute("href")).toContain("/dashboard/");
      return link;
    });
    await page.model.load();
    expect(ownerReads).toBe(2);
    expect(page.query('a[title="Existing owner"]')).toBe(namedLink);
    lookup.resolve({ sessions: [] });
    await waitForSolid(() => {
      expect(page.query('a[title="Existing owner"]')).toBeNull();
      expect(page.query(".worktree-row__owner")?.textContent).toBe("Session");
    });
  });

  it("shows pending list readiness and retries a failed first read", async () => {
    const first = deferred<{ worktrees: WorktreeRecord[] }>();
    const request = listRequest([worktree()]).mockReturnValueOnce(first.promise);
    const page = createWorktreesPage(request).mount();
    await waitForRead(request);
    await waitForSolid(() => expect(page.query(".session-list--skeleton")).not.toBeNull());
    expect(page.element.textContent).not.toContain("No managed worktrees");
    const cleanup = page.button("Clean up now");
    expect(cleanup).toMatchObject({ disabled: true });

    first.reject(new Error("List unavailable"));
    await waitForSolid(() => expect(page.button("Retry")).toBeDefined());
    expect(page.query('[role="alert"]')?.textContent).toContain("List unavailable");
    page.button("Retry").click();
    await waitForSolid(() =>
      expect(page.query('button[aria-label="Delete: worktree-1"]')).not.toBeNull(),
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(page.query('[role="alert"]')).toBeNull();
    expect(page.button("Clean up now")).toBe(cleanup);
    expect(cleanup.disabled).toBe(false);
  });

  it("retains a rejected creation draft and releases its pending presentation", async () => {
    const created = deferred<unknown>();
    const request = vi.fn((method: string) =>
      method === "worktrees.create"
        ? created.promise
        : Promise.resolve({ worktrees: [worktree()] }),
    );
    const page = await createWorktreesPage(request, {
      createOpen: true,
      createRepoRoot: "/tmp/repo",
    }).ready();
    const name = page.query<HTMLInputElement>('input[aria-label="Name"]')!;
    const access = vi.spyOn(page.model, "operatorAccess", "get");
    name.value = "retained draft";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(access).not.toHaveBeenCalled();
    page.button("Create").click();
    await waitForCall(request, "worktrees.create", {
      repoRoot: "/tmp/repo",
      name: "retained draft",
    });
    await waitForSolid(() =>
      expect(page.draftControls().every((input) => input.disabled)).toBe(true),
    );
    created.reject(new Error("Creation unavailable"));
    await waitForSolid(() => expect(page.button("Create")?.disabled).toBe(false));
    expect(page.query<HTMLInputElement>('input[aria-label="Name"]')?.value).toBe("retained draft");
    expect(page.query('[role="alert"]')?.textContent).toContain("Creation unavailable");
  });

  it("keeps local creation editable but disables server actions while offline", async () => {
    const request = listRequest([worktree(), worktree("removed", { removedAt: 2 })]);
    const { source, page } = mutablePage(request);
    source.setScopes(["operator.admin"]);
    page.mount();
    await waitForSolid(() => expect(page.model.records).toHaveLength(2));
    expect(page.deleteButton()).not.toBeNull();
    expect(page.query('button[aria-label="Restore: removed"]')).toBe(page.button("Restore"));
    page.model.update({ createOpen: true, createRepoRoot: "/tmp/repo", createName: "local draft" });
    source.emit(false);
    await settle();
    expect(page.button("New worktree").disabled).toBe(false);
    expectDisabled(page, ["Clean up now", "Create", "Restore"]);
    expect(page.deleteButton().disabled).toBe(true);
    const name = page.query<HTMLInputElement>('input[aria-label="Name"]')!;
    expect(name).toMatchObject({ disabled: false, value: "local draft" });
  });

  it("keeps read-only viewers in browsing mode without branch or mutation RPCs", async () => {
    const record = worktree();
    const request = listRequest([record]);
    const { source, page } = mutablePage(request, { createRepoRoot: "/tmp/repo" });
    source.setScopes(
      ["operator.read"],
      ["worktrees.list", "worktrees.branches", "worktrees.remove", "worktrees.gc"],
    );
    page.mount();

    await waitForSolid(() => expect(page.model.records).toEqual([record]));
    await settle();
    expect(page.query(".callout.info")?.textContent).toContain(
      "You need write access to view worktrees and admin access to change them on this page.",
    );
    expectDisabled(page, ["New worktree", "Clean up now"]);
    expect(page.deleteButton().disabled).toBe(true);

    await page.model.loadCreateBranches();
    await page.model.removeWorktree(record);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("worktrees.branches");
    expect(request.mock.calls.map(([method]) => method)).not.toContain("worktrees.remove");
    expect(showConfirmDialog).not.toHaveBeenCalled();
  });

  it("closes an open create draft when admin access is lost", async () => {
    const request = listRequest([worktree()]);
    const { source, page } = mutablePage(request, { createRepoRoot: "/tmp/repo" });
    await page.ready();
    const newWorktreeButton = page.button("New worktree");
    expect(newWorktreeButton?.getAttribute("aria-expanded")).toBe("false");
    newWorktreeButton?.click();
    await settle();
    expect(page.draftControls()).toHaveLength(3);
    expect(newWorktreeButton?.getAttribute("aria-expanded")).toBe("true");

    const remove = page.deleteButton();
    expect(remove.disabled).toBe(false);
    source.setScopes(["operator.read"]);
    await settle();
    expect(remove.disabled).toBe(true);
    expect(page.model.createOpen).toBe(false);
    expect(page.draftControls()).toHaveLength(0);
    expect(newWorktreeButton?.disabled).toBe(true);
    expect(newWorktreeButton?.getAttribute("aria-expanded")).toBe("false");
    newWorktreeButton?.click();
    expect(request.mock.calls.map(([method]) => method)).not.toContain("worktrees.create");
  });

  it("distinguishes scheduled cleanup from a stopped cleanup that can be retried safely", async () => {
    const receipt = { reason: "Save the inner repository first.", attempts: 1 };
    const retryAt = Date.UTC(2032, 0, 2, 12);
    const request = listRequest([
      worktree("kept", { cleanup: { ...receipt, state: "preserved", nextAttemptAt: null } }),
      worktree("scheduled", { cleanup: { ...receipt, state: "retrying", nextAttemptAt: retryAt } }),
    ]);
    const page = await createWorktreesPage(request).ready();
    expect(page.element.textContent).toContain("Cleanup stopped");
    expect(page.element.textContent).toContain(receipt.reason);
    expect(page.element.textContent).toContain(`Will retry after ${formatCompactMs(retryAt)}`);
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    page.button("Retry cleanup").click();
    await waitForCall(request, "worktrees.remove", { id: "kept", retryPreserved: true });
    expect(showConfirmDialog).toHaveBeenCalledOnce();
  });

  it("serializes list refreshes and row mutations", async () => {
    const record = worktree();
    const removedRecord = worktree("worktree-1", { removedAt: 2 });
    const pendingList = deferred<{ worktrees: WorktreeRecord[] }>();
    const list = vi
      .fn()
      .mockResolvedValueOnce({ worktrees: [record] })
      .mockReturnValueOnce(pendingList.promise)
      .mockResolvedValue({ worktrees: [removedRecord] });
    const request = vi.fn((method: string) =>
      method === "worktrees.list" ? list() : Promise.resolve({ removed: true }),
    );
    const page = await createWorktreesPage(request).ready();
    await waitForSolid(() => expect(page.model.records).toEqual([record]));

    const refreshing = page.model.load();
    await waitForSolid(() => expect(list).toHaveBeenCalledTimes(2));
    await settle();

    const deleteButton = page.deleteButton();
    expect(deleteButton?.disabled).toBe(true);
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    await page.model.removeWorktree(record);
    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalledWith("worktrees.remove", { id: record.id });

    pendingList.resolve({ worktrees: [record] });
    await refreshing;
    await waitForSolid(() => expect(deleteButton?.disabled).toBe(false));

    await page.model.removeWorktree(record);
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("worktrees.remove", { id: record.id });
    expect(list).toHaveBeenCalledTimes(3);
    expect(page.model.records).toEqual([removedRecord]);
  });

  it("clears stale records when a null-client gateway source is replaced", async () => {
    const page = createWorktreesPage();
    page.model.records = [worktree("stale")];
    page.setGateway(gatewayWithSnapshot(null, false));
    page.mount();
    await settle();
    expect(page.model.records).toHaveLength(1);

    page.setGateway(gatewayWithSnapshot(null, false));
    await settle();
    expect(page.model.records).toEqual([]);
  });

  it("starts a replacement-client load after disconnecting during an in-flight load", async () => {
    const first = deferred<{ worktrees: [] }>();
    const firstRequest = vi.fn(() => first.promise);
    const secondRequest = listRequest();
    const page = createWorktreesPage(firstRequest).mount();
    await waitForSolid(() => expect(firstRequest).toHaveBeenCalledOnce());
    expect(page.model.loading).toBe(true);

    page.unmount();
    page.setGateway(requestGateway(secondRequest));
    page.mount();

    await waitForSolid(() => expect(secondRequest).toHaveBeenCalledOnce());
    await waitForSolid(() => expect(page.model.loading).toBe(false));

    first.resolve({ worktrees: [] });
    await Promise.resolve();
    expect(page.model.loading).toBe(false);
  });

  it("never force-removes through a replacement gateway", async () => {
    const pendingRemove = deferred<unknown>();
    const firstRequest = pendingRequest("worktrees.remove", pendingRemove.promise);
    const secondRequest = listRequest();
    const page = createWorktreesPage(firstRequest);
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    page.mount();
    await waitForRead(firstRequest);

    const removing = page.model.removeWorktree(worktree());
    await waitForCall(firstRequest, "worktrees.remove", { id: "worktree-1" });

    page.setGateway(requestGateway(secondRequest));
    await settle();
    pendingRemove.reject(new Error("snapshot failed: stale gateway"));
    await removing;

    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(secondRequest).not.toHaveBeenCalledWith("worktrees.remove", {
      id: "worktree-1",
      force: true,
    });
    expect(page.model).toMatchObject({ error: null, operation: null });
  });

  it.each(["replacement", "admin loss", "admin loss before force"])(
    "does not remove after %s during confirmation",
    async (transition) => {
      const force = transition === "admin loss before force";
      const confirmation = deferred<boolean>();
      if (force) {
        vi.mocked(showConfirmDialog).mockResolvedValueOnce(true);
      }
      vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
      const request = force
        ? vi.fn(async (method: string, params?: Record<string, unknown>) =>
            method === "worktrees.remove" && !params?.force
              ? { removed: false, snapshotError: "nested gitlink" }
              : { worktrees: [] },
          )
        : listRequest();
      const replacement = listRequest();
      const { source, page } = mutablePage(request);
      page.mount();
      await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
      const removing = page.model.removeWorktree(worktree());
      await waitForSolid(() => expect(showConfirmDialog).toHaveBeenCalledTimes(force ? 2 : 1));
      if (transition === "replacement") {
        page.setGateway(requestGateway(replacement));
        await settle();
      } else {
        source.setScopes(["operator.read"]);
      }
      confirmation.resolve(true);
      await removing;
      const params = { id: "worktree-1", ...(force ? { force: true } : {}) };
      expect(request).not.toHaveBeenCalledWith("worktrees.remove", params);
      if (transition === "replacement") {
        expect(replacement).not.toHaveBeenCalledWith("worktrees.remove", params);
      }
    },
  );

  it("surfaces the snapshot failure after a forced removal", async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) =>
      method === "worktrees.remove"
        ? { removed: Boolean(params?.force), snapshotError: "nested gitlink" }
        : { worktrees: [] },
    );
    const page = createWorktreesPage(request);
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    page.mount();
    await waitForRead(request);

    await page.model.removeWorktree(worktree());
    expect(request).toHaveBeenCalledWith("worktrees.remove", { id: "worktree-1" });
    expect(request).toHaveBeenCalledWith("worktrees.remove", { id: "worktree-1", force: true });
    expect(showConfirmDialog).toHaveBeenCalledTimes(2);
    expect(page.model.error).toBe("nested gitlink");
    await settle();
    expect(page.query(".callout.danger")?.textContent).toContain("nested gitlink");
  });

  it.each(["restore", "create", "gc"] as const)(
    "retires pending %s across a same-client reconnect",
    async (operation) => {
      const pending = deferred<unknown>();
      const list = vi.fn(async () => ({ worktrees: [] }));
      const request = vi.fn((method: string) =>
        method === `worktrees.${operation}` ? pending.promise : list(),
      );
      const { source, page } = mutablePage(request, { createRepoRoot: "/tmp/repo" });
      page.mount();
      await waitForRead(request);
      expect(list).toHaveBeenCalledOnce();
      const running =
        operation === "restore"
          ? page.model.restore(worktree())
          : operation === "create"
            ? page.model.createWorktree()
            : page.model.gc();
      await waitForCall(
        request,
        `worktrees.${operation}`,
        operation === "restore"
          ? { id: "worktree-1" }
          : operation === "create"
            ? { repoRoot: "/tmp/repo" }
            : {},
      );
      expect(page.model).toMatchObject({
        operation: operation === "restore" ? "row" : operation,
        loading: operation === "gc",
      });
      if (operation === "gc") {
        await waitForSolid(() => expect(page.button("Loading…")).toMatchObject({ disabled: true }));
      }
      source.emit(false);
      source.emit(true);
      expect(page.model.operation).not.toBe("create");
      if (operation === "gc") {
        await waitForSolid(() => expect(list).toHaveBeenCalledTimes(2));
        await waitForSolid(() => expect(page.model.loading).toBe(false));
        pending.resolve({});
      } else {
        pending.reject(new Error("stale operation error"));
      }
      await running;
      expect(page.model).toMatchObject({ error: null, operation: null, loading: false });
      if (operation === "gc") {
        await waitForSolid(() =>
          expect(page.button("Clean up now")).toMatchObject({ disabled: false }),
        );
      }
    },
  );

  it.each([
    { refreshFails: false, error: "restore failed: OPENAI_API_KEY=sk-123...cdef" },
    { refreshFails: true, error: "list failed" },
  ])(
    "reconciles a restore failure (refresh fails: $refreshFails)",
    async ({ refreshFails, error }) => {
      const record = worktree();
      let listRequests = 0;
      const request = vi.fn((method: string) => {
        if (method === "worktrees.list") {
          return ++listRequests > 1 && refreshFails
            ? Promise.reject(new Error("list failed"))
            : Promise.resolve({ worktrees: [record] });
        }
        return method === "worktrees.restore"
          ? Promise.reject(new Error("restore failed: OPENAI_API_KEY=sk-1234567890abcdef"))
          : Promise.resolve({});
      });
      const page = createWorktreesPage(request).mount();
      await waitForSolid(() => expect(listRequests).toBe(1));
      await waitForSolid(() => expect(page.model.loading).toBe(false));
      await page.model.restore(record);
      expect(listRequests).toBe(2);
      expect(page.model).toMatchObject({ error, operation: null });
    },
  );

  it("surfaces an operation failure after an earlier list failure", async () => {
    let listRequests = 0;
    const request = vi.fn((method: string) => {
      if (method === "worktrees.list") {
        listRequests += 1;
        return listRequests === 1
          ? Promise.reject(new Error("stale list failure"))
          : Promise.resolve({ worktrees: [] });
      }
      if (method === "worktrees.restore") {
        return Promise.reject(new Error("restore failed"));
      }
      return Promise.resolve({});
    });
    const page = createWorktreesPage(request);
    page.mount();
    await waitForSolid(() => expect(page.model.error).toBe("stale list failure"));

    await page.model.restore(worktree());

    expect(page.model.error).toBe("restore failed");
  });

  it("does not offer list Retry after a delete confirmation replaces the refresh error", async () => {
    const request = listRequest([worktree()]);
    const page = await createWorktreesPage(request).ready();
    request.mockRejectedValueOnce(new Error("Refresh unavailable"));
    await page.model.load();
    await waitForSolid(() => expect(page.button("Retry")).toBeDefined());

    vi.mocked(showConfirmDialog).mockRejectedValueOnce(new Error("Confirmation unavailable"));
    page.deleteButton().click();

    await waitForSolid(() =>
      expect(page.query('[role="alert"]')?.textContent).toContain("Confirmation unavailable"),
    );
    expect(page.button("Retry")).toBeUndefined();
    expect(page.query('button[aria-label="Delete: worktree-1"]')).not.toBeNull();
    expect(request.mock.calls.map(([method]) => method)).not.toContain("worktrees.remove");
  });

  it("reads repository paths again only when the displayed inventory changes", async () => {
    const readRoot = vi.fn(() => "/repos/first");
    const request = listRequest([
      {
        ...worktree(),
        get repoRoot() {
          return readRoot();
        },
      },
    ]);
    const { source, page } = mutablePage(request, { createOpen: true });
    await page.ready();
    await waitForSolid(() =>
      expect(page.query('.session-row__fact[title="/repos/first"]')).not.toBeNull(),
    );
    readRoot.mockClear();
    source.emit(true);
    await settle();
    expect(readRoot).not.toHaveBeenCalled();

    request.mockResolvedValueOnce({
      worktrees: [worktree("replacement", { repoRoot: "/repos/next" })],
    });
    await page.model.load();
    await waitForSolid(() =>
      expect(page.query('.session-row__fact[title="/repos/next"]')).not.toBeNull(),
    );
    page.query<HTMLButtonElement>("#worktrees-create-repo")!.click();
    await waitForSolid(() => {
      const choices = [...document.querySelectorAll('[role="option"]')].map(
        (node) => node.textContent,
      );
      expect(choices.some((choice) => choice?.includes("/repos/next"))).toBe(true);
      expect(choices.some((choice) => choice?.includes("/repos/first"))).toBe(false);
    });
  });

  it("keeps an in-progress repository draft when the list refresh completes", async () => {
    const pendingList = deferred<unknown>();
    const request = vi.fn((method: string) =>
      method === "worktrees.list" ? pendingList.promise : Promise.resolve({ branches: [] }),
    );
    const page = createWorktreesPage(request, { createOpen: true }).mount();
    await waitForRead(request);

    page.query<HTMLButtonElement>("#worktrees-create-repo")!.click();
    await selectReferenceOption("Enter another repository path…");
    await waitForSolid(() =>
      expect(page.query('input[aria-label="Enter another repository path…"]')).not.toBeNull(),
    );
    const repository = page.query<HTMLInputElement>(
      'input[aria-label="Enter another repository path…"]',
    )!;
    repository.value = "/tmp/new-repo";
    repository.dispatchEvent(new Event("input", { bubbles: true }));
    pendingList.resolve({ worktrees: [] });
    await waitForSolid(() => expect(page.model.loading).toBe(false));

    expect(repository.value).toBe("/tmp/new-repo");
    expect(request.mock.calls.map(([method]) => method)).not.toContain("worktrees.branches");
    repository.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForRead(request, "worktrees.branches", { repoRoot: "/tmp/new-repo" });
  });

  it("locks the create draft and its toggle until create settles", async () => {
    const pendingCreate = deferred<unknown>();
    const request = pendingRequest("worktrees.create", pendingCreate.promise);
    const page = await createWorktreesPage(request, {
      createOpen: true,
      createRepoRoot: "/tmp/repo",
      createName: "submitted-name",
      createBaseRef: "main",
    }).ready();

    const toggleButton = page.button("New worktree");
    const creating = page.model.createWorktree();
    toggleButton?.click();
    expect(page.model.createOpen).toBe(true);
    await waitForCall(request, "worktrees.create", {
      baseRef: "main",
      name: "submitted-name",
      repoRoot: "/tmp/repo",
    });
    await settle();
    const createButton = page.query<HTMLButtonElement>(".settings-row button.btn--sm");
    expect(page.draftControls().map((input) => input.disabled)).toEqual([true, true, true]);
    expect([createButton?.disabled, toggleButton?.disabled]).toEqual([true, true]);

    toggleButton?.click();
    expect(page.model.createOpen).toBe(true);
    pendingCreate.resolve({});
    await creating;
    await settle();
    expect(page.model.createOpen).toBe(false);
    expect(toggleButton?.disabled).toBe(false);

    toggleButton?.click();
    await settle();
    expect(page.draftControls().map((input) => input.disabled)).toEqual([false, false, false]);
  });

  it.each([
    [8, undefined],
    [200, "main"],
  ] as const)(
    "opens creation from %i held worktrees and leaves base resolution to the Gateway (%s)",
    async (count, defaultBranch) => {
      const repoRoot = "/fixture/checkout";
      const root = vi.fn(() => repoRoot);
      const records = Array.from({ length: count }, (_, index) => ({
        ...worktree(String(index)),
        get repoRoot() {
          return root();
        },
      }));
      let inventory: WorktreeRecord[] = records;
      const branches = deferred<unknown>();
      const request = vi.fn(async (method: string) =>
        method === "worktrees.branches" ? branches.promise : { worktrees: inventory },
      );
      const page = createWorktreesPage(request);
      Object.assign(page.model.context, {
        agents: {
          state: {
            agentsList: { defaultId: "agent", agents: [{ id: "agent", workspace: repoRoot }] },
          },
        },
      });
      await page.ready();
      const row = page.repository();
      expect(row?.textContent).toBe("checkout");
      root.mockClear();
      const access = vi.spyOn(page.model, "operatorAccess", "get");
      const pending = vi.spyOn(page.model, "operationPending", "get");
      const open = page.button("New worktree");
      open.focus();
      open.click();
      await waitForRead(request, "worktrees.branches", { repoRoot });
      expect(page.query("#worktrees-create-repo")?.textContent).toContain("checkout");
      branches.resolve({ branches: [{ name: "main" }], headBranch: "main", defaultBranch });
      await waitForSolid(() => expect(page.model.createBranches).toEqual(["main"]));
      await waitForSolid(() => expect(page.model.createBranchesRefreshing).toBe(false));
      expect(access.mock.calls.length).toBeLessThan(8);
      expect(pending.mock.calls.length).toBeLessThan(8);
      expect(document.activeElement).toBe(open);
      expect(page.repository()).toBe(row);
      expect(root).not.toHaveBeenCalled();
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "worktrees.list",
        "worktrees.branches",
      ]);
      inventory = [worktree("0", { repoRoot: "/fixture/replacement" })];
      page.button("Create").click();
      await waitForCall(request, "worktrees.create", { repoRoot });
      await waitForSolid(() => expect(page.repository()?.textContent).toBe("replacement"));
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "worktrees.list",
        "worktrees.branches",
        "worktrees.create",
        "worktrees.list",
      ]);
    },
  );

  it("retires old-repository branches and preserves an unlisted explicit ref after discovery and creation fail", async () => {
    const old = deferred<unknown>();
    const request = vi.fn((method: string, params?: { repoRoot?: string }) => {
      if (method === "worktrees.branches") {
        return params?.repoRoot === "/tmp/repo"
          ? old.promise
          : Promise.reject(new Error("No branch catalog"));
      }
      if (method === "worktrees.create") {
        return Promise.reject(new Error("Creation unavailable"));
      }
      return Promise.resolve({ worktrees: [] });
    });
    const page = await createWorktreesPage(request, {
      createOpen: true,
      createRepoRoot: "/tmp/repo",
      createBaseRef: "old-branch",
      createBranches: ["old-branch"],
    }).ready();
    void page.model.loadCreateBranches();
    await waitForRead(request, "worktrees.branches", { repoRoot: "/tmp/repo" });
    page.model.setCreateRepository("/srv/custom");
    expect(page.model.createBaseRef).toBe("");
    expect(page.model.createBranches).toEqual([]);
    old.resolve({ branches: [{ name: "old-branch" }] });
    await page.model.loadCreateBranches();
    expect(page.model.createBranches).toEqual([]);
    page.query<HTMLButtonElement>("#worktrees-base-ref")!.click();
    await selectReferenceOption("Enter a branch, tag, or commit…");
    await waitForSolid(() =>
      expect(page.query('input[aria-label="Enter a branch, tag, or commit…"]')).not.toBeNull(),
    );
    const ref = page.query<HTMLInputElement>(
      'input[aria-label="Enter a branch, tag, or commit…"]',
    )!;
    ref.value = "v1.2.3";
    ref.dispatchEvent(new Event("input", { bubbles: true }));
    page.button("Create").click();
    await waitForCall(request, "worktrees.create", { repoRoot: "/srv/custom", baseRef: "v1.2.3" });
    await waitForSolid(() =>
      expect(page.query('[role="alert"]')?.textContent).toContain("Creation unavailable"),
    );
    expect(page.query('input[aria-label="Enter a branch, tag, or commit…"]')).toBe(ref);
    expect(ref.value).toBe("v1.2.3");
  });

  it("ignores a stale branch failure after a newer request succeeds", async () => {
    const firstBranches = deferred<unknown>();
    let branchRequests = 0;
    const request = vi.fn((method: string) => {
      if (method === "worktrees.branches") {
        branchRequests += 1;
        return branchRequests === 1
          ? firstBranches.promise
          : Promise.resolve({ branches: [{ name: "main" }], headBranch: "main" });
      }
      return Promise.resolve({ worktrees: [] });
    });
    const page = createWorktreesPage(request, {
      createRepoRoot: "/tmp/repo",
      createBaseRef: "release",
    }).mount();
    await waitForRead(request);

    void page.model.loadCreateBranches();
    void page.model.loadCreateBranches();
    await waitForSolid(() => expect(page.model.createBranches).toEqual(["main"]));
    expect(page.model.createBaseRef).toBe("release");

    firstBranches.reject(new Error("stale branch failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(page.model.createBranches).toEqual(["main"]);
    expect(page.model.createBaseRef).toBe("release");
  });
});
