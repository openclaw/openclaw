/* @vitest-environment jsdom */
import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import * as toast from "../lib/toast.ts";
import { createGatewayHarness, mountSidebar } from "../test-helpers/app-sidebar.ts";
import { createDataTransferStub } from "../test-helpers/drag-data.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import { createModalDialogTestFixture, submitInputDialog } from "../test-helpers/modal-dialog.ts";
import {
  createSessionGroup,
  runSessionAction,
  setSessionsStatusFilter,
} from "./session-organizer-menu.runtime.ts";
import "../test-helpers/app-sidebar-suite.ts";
import "./app-sidebar.tsx";

async function mountFamily(
  options: {
    paged?: boolean;
    activeParent?: boolean;
    parentOnly?: boolean;
    beforePatch?: Promise<void>;
    destinations?: boolean;
    promoted?: boolean;
    chosenParent?: boolean;
    archivedChild?: boolean;
    categorizedDestination?: boolean;
  } = {},
) {
  const row = (id: string, updatedAt: number, extra: Partial<GatewaySessionRow>) => ({
    key: `agent:main:${id}`,
    sessionId: `${id}-id`,
    kind: "direct" as const,
    updatedAt,
    ...extra,
  });
  const childKey = options.destinations ? "agent:main:dashboard:child" : "agent:main:child";
  const family: { parent: GatewaySessionRow; child: GatewaySessionRow } = {
    parent: row("parent", 1, {
      label: "Archived parent",
      childSessions: [childKey],
      archived: !options.activeParent,
    }),
    child: row("child", 2, {
      key: childKey,
      label: "Surviving child",
      ...(options.archivedChild ? { archived: true, archivedAt: 10 } : {}),
      ...(options.chosenParent ? { sidebarParentKey: "agent:main:planning" } : {}),
      ...(options.promoted ? { sidebarRoot: true } : {}),
      parentSessionKey: "agent:main:parent",
      spawnedBy: options.parentOnly ? undefined : "agent:main:parent",
    }),
  };
  const destinations = options.destinations
    ? [
        row("planning", 3, {
          label: "Release planning",
          ...(options.archivedChild ? { category: "Projects" } : {}),
          ...(options.categorizedDestination
            ? { category: "Projects", spawnedBy: "agent:main:main" }
            : {}),
        }),
        row("descendant", 4, { label: "Nested work", parentSessionKey: family.child.key }),
        row("subagent:run", 5, { label: "Hidden run" }),
      ]
    : [];
  const patches: Record<string, unknown>[] = [];
  const request = createGatewayRequestMock(async (method, raw) => {
    const params = isRecord(raw) ? raw : {};
    const { parent, child } = family;
    if (method === "sessions.list") {
      const rows = [parent, child, ...destinations];
      const search = params.search;
      if (options.paged && params.limit === 100) {
        const first = params.offset === undefined;
        return {
          ...sessionsResult(
            first
              ? [child, ...destinations.slice(1)]
              : params.offset === 3
                ? [destinations[0]!]
                : [],
            2,
          ),
          hasMore: first,
          nextOffset: first ? 3 : undefined,
        };
      }
      return {
        ...sessionsResult(
          typeof search === "string"
            ? rows.filter((candidate) => candidate.label?.includes(search))
            : rows,
          child.updatedAt ?? 1,
        ),
        groups: ["Projects"],
      };
    }
    if (method === "sessions.describe") {
      return { session: params.key === parent.key ? parent : child };
    }
    if (method === "sessions.groups.list" || method === "sessions.groups.put") {
      return { groups: [{ name: "Projects", position: 0 }], sectionOrder: [] };
    }
    if (method === "sessions.patch") {
      patches.push(params);
      await options.beforePatch;
      family.child = {
        ...child,
        ...(typeof params.sidebarParentKey === "string"
          ? { sidebarParentKey: params.sidebarParentKey, sidebarRoot: false }
          : params.sidebarParentKey === null || params.sidebarRoot
            ? { sidebarParentKey: undefined }
            : {}),
        ...(typeof params.sidebarRoot === "boolean" ? { sidebarRoot: params.sidebarRoot } : {}),
        category: typeof params.category === "string" ? params.category : undefined,
        updatedAt: (child.updatedAt ?? 1) + 1,
      };
      return { ok: true, key: child.key, path: "", entry: { ...family.child } };
    }
    return method === "sessions.groups.defaults" ? { defaults: [] } : {};
  });
  const gateway = createGatewayHarness(createTestGatewayClient(request));
  const sessionKey = family.child.key;
  gateway.publish({ sessionKey });
  const sessions = createTestSessionCapability(gateway.gateway);
  await sessions.refresh({ agentId: "main", force: true });
  await sessions.groupsLoad();
  const { sidebar } = await mountSidebar(gateway.gateway, sessions);
  sidebar.connected = true;
  sidebar.activeRouteId = "chat";
  sidebar.sessionKey = sessionKey;
  await sidebar.updateComplete;
  return { sidebar, sessions, family, patches };
}

it("moves only the held child before the receipt without enabling Pin, then restores it on refusal", async () => {
  const pending = Promise.withResolvers<void>();
  const refusal = "This session could not be moved.";
  const { sidebar, sessions, family, patches } = await mountFamily({
    activeParent: true,
    beforePatch: pending.promise,
  });
  const selector = '.sidebar-recent-session[data-session-key="' + family.child.key + '"]';
  const rendered = () => [...sidebar.querySelectorAll(selector)];
  const row = sidebar.findSidebarMenuSessionByKey(family.child.key)!;
  expect(row.isChild).toBe(true);
  const move = runSessionAction(sidebar.sessionOrganizer, row, { kind: "move-to-top-level" });
  try {
    await expect.poll(() => patches.length).toBe(1);
    await sidebar.updateComplete;
    expect(rendered()).toHaveLength(1);
    expect(rendered()[0]?.classList.contains("sidebar-recent-session--child")).toBe(false);
    expect(rendered()[0]?.querySelector("[data-sidebar-session-pin]:enabled")).toBeNull();
    const held = sessions.state.result?.sessions.find(({ key }) => key === family.child.key);
    expect(held).toMatchObject({
      sessionId: family.child.sessionId,
      parentSessionKey: family.parent.key,
      spawnedBy: family.parent.key,
    });
    expect(held?.sidebarRoot).not.toBe(true);
  } finally {
    pending.reject(new GatewayProtocolRequestError({ code: "INVALID_REQUEST", message: refusal }));
    await move;
  }
  await sidebar.updateComplete;
  expect(rendered()).toHaveLength(1);
  expect(rendered()[0]?.classList.contains("sidebar-recent-session--child")).toBe(true);
  expect(sidebar.sessionData.sessionMutationError).toBe(refusal);
});

it.each(["existing group", "new group"])(
  "keeps an archived parent's child independent after moving to a %s",
  async (action) => {
    const { sidebar, sessions, family, patches } = await mountFamily();
    const modal = createModalDialogTestFixture();
    try {
      const row = sidebar.findSidebarSessionByKey(family.child.key)!;
      expect(row).toMatchObject({ isChild: false, pinnable: false });
      if (action === "existing group") {
        await sidebar.sessionOrganizer.assignSessionCategory(row, "Projects");
      } else {
        const operation = modal.track(createSessionGroup(sidebar.sessionOrganizer, [row]));
        await submitInputDialog("Projects");
        await operation;
      }
      expect(patches).toEqual([
        expect.objectContaining({
          category: "Projects",
          sidebarRoot: true,
          expectedSidebarRoot: false,
          expectedArchived: false,
          expectedSidebarParentKey: null,
          expectedCategory: null,
        }),
      ]);
      family.parent = { ...family.parent, archived: false, updatedAt: 10 };
      family.child = { ...family.child, category: undefined, updatedAt: 11 };
      await sessions.refresh({ agentId: "main", force: true });
      await sidebar.updateComplete;
      expect(sidebar.findSidebarSessionByKey(family.child.key)).toMatchObject({
        isChild: false,
        sidebarRoot: true,
      });
      expect(family.child).toMatchObject({
        sessionId: "child-id",
        parentSessionKey: family.parent.key,
        spawnedBy: family.parent.key,
      });
      sidebar.sidebarEntries = [];
      sidebar.onUpdateSidebarEntries = (entries) => {
        sidebar.sidebarEntries = entries;
      };
      sidebar
        .querySelector<HTMLButtonElement>(
          `[data-session-key="${family.child.key}"] [data-sidebar-session-pin]`,
        )!
        .click();
      await sidebar.updateComplete;
      expect(sidebar.sidebarEntries).toEqual([`session:${family.child.key}`]);
      expect(patches).toHaveLength(1);
    } finally {
      await modal.cleanup();
    }
  },
);

it("moves a demoted saved child out of Pinned without forgetting its pin", async () => {
  const { sidebar, sessions, family } = await mountFamily();
  const key = family.child.key;
  sidebar.sidebarEntries = [`session:${key}`];
  const placementsAfter = async (sidebarRoot: boolean) => {
    await sessions.patch(key, { sidebarRoot });
    await sidebar.updateComplete;
    return [...sidebar.querySelectorAll(`.sidebar-recent-session[data-session-key="${key}"]`)].map(
      (row) => row.closest<HTMLElement>("[data-session-section]")?.dataset.sessionSection,
    );
  };
  expect(await placementsAfter(true)).toEqual(["pinned"]);
  expect(await placementsAfter(false)).toEqual(["ungrouped"]);
  expect(await placementsAfter(true)).toEqual(["pinned"]);
});

it("reorders two pins on a center drop without writing session placement", async () => {
  const { sidebar, family, patches } = await mountFamily({
    destinations: true,
    promoted: true,
    activeParent: true,
  });
  const first = family.child.key,
    second = "agent:main:planning";
  sidebar.sidebarEntries = [`session:${first}`, `session:${second}`];
  sidebar.onUpdateSidebarEntries = (entries) => {
    sidebar.sidebarEntries = entries;
  };
  await sidebar.updateComplete;
  const pin = (key: string) =>
    sidebar.querySelector<HTMLElement>(
      `[data-session-section="pinned"] .sidebar-recent-session[data-session-key="${key}"]`,
    )!;
  const transfer = createDataTransferStub();
  const drag = (key: string, type: string) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: 20 });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    pin(key).dispatchEvent(event);
  };
  vi.spyOn(pin(second), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 40));
  drag(first, "dragstart");
  drag(second, "dragover");
  drag(second, "drop");
  await sidebar.updateComplete;
  expect(sidebar.sidebarEntries).toEqual([`session:${second}`, `session:${first}`]);
  expect(patches).toEqual([]);
});

it("continues past a filtered picker page without reporting no eligible sessions", async () => {
  const { sidebar, family, patches } = await mountFamily({
    destinations: true,
    promoted: true,
    paged: true,
  });
  const modal = createModalDialogTestFixture();
  try {
    const row = sidebar.findSidebarMenuSessionByKey(family.child.key)!;
    const operation = modal.track(
      runSessionAction(sidebar.sessionOrganizer, row, { kind: "move-under-session" }),
    );
    const results = () => document.querySelector(".session-parent-picker__results");
    await expect.poll(() => results()?.textContent).toContain("Load more");
    expect(results()?.textContent).not.toContain("No eligible sessions");
    results()?.querySelector<HTMLButtonElement>("button")!.click();
    await expect.poll(() => results()?.textContent).toBe("Release planning");
    results()?.querySelector<HTMLButtonElement>("button")!.click();
    await operation;
    expect(patches[0]?.sidebarParentKey).toBe("agent:main:planning");
  } finally {
    await modal.cleanup();
  }
});

it.each(["promoted", "archived parent", "hidden parent", "filtered parent"])(
  "uses stored placement rather than visible placement for Undo (%s)",
  async (previous) => {
    const { sidebar, family, patches } = await mountFamily({
      activeParent: previous !== "archived parent",
      destinations: true,
      promoted: true,
    });
    const modal = createModalDialogTestFixture();
    const show = vi.spyOn(toast, "showToast").mockReturnValue(true);
    onTestFinished(() => show.mockRestore());
    try {
      const row = sidebar.findSidebarMenuSessionByKey(family.child.key)!;
      const operation = modal.track(
        runSessionAction(
          sidebar.sessionOrganizer,
          previous === "promoted"
            ? { ...row, pinned: true }
            : {
                ...row,
                sidebarRoot: false,
                sidebarParentKey: previous === "hidden parent" ? undefined : family.parent.key,
                sidebarParentHidden: previous === "hidden parent",
                visibleSidebarParentKey: null,
              },
          { kind: "move-under-session" },
        ),
      );
      const choices = () =>
        Array.from(
          document.querySelectorAll<HTMLButtonElement>(".session-parent-picker__results button"),
        );
      await expect
        .poll(() => choices().map((button) => button.textContent))
        .toEqual(
          previous === "archived parent"
            ? ["Release planning"]
            : ["Archived parent", "Release planning"],
        );
      const input = document.querySelector<HTMLInputElement>(".session-parent-picker input")!;
      input.value = "planning";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await expect
        .poll(() => choices().map((button) => button.textContent))
        .toEqual(["Release planning"]);
      choices()[0]!.click();
      await operation;
      expect(patches).toEqual([
        expect.objectContaining({
          key: family.child.key,
          expectedSessionId: "child-id",
          expectedSidebarRoot: previous === "promoted",
          expectedSidebarParentKey:
            previous === "hidden parent"
              ? { hiddenAt: 2 }
              : previous === "promoted"
                ? null
                : family.parent.key,
          expectedArchived: false,
          expectedCategory: null,
          sidebarParentKey: "agent:main:planning",
        }),
      ]);
      if (previous === "hidden parent" || previous === "archived parent") {
        const notice = show.mock.calls.at(-1)?.[0];
        expect(notice?.onAction).toBeUndefined();
        expect(notice?.message).toContain("can’t undo");
        expect(patches).toHaveLength(1);
        return;
      }
      show.mock.calls.at(-1)?.[0].onAction?.();
      await expect
        .poll(() => patches[1])
        .toMatchObject({
          ...(previous === "promoted"
            ? { sidebarRoot: true }
            : { sidebarParentKey: family.parent.key }),
          expectedSidebarParentKey: "agent:main:planning",
          expectedSidebarRoot: false,
          expectedSessionId: "child-id",
        });
      expect(patches[1]).not.toHaveProperty("pinned");
      expect(patches[1]?.sidebarParentKey).toBe(previous === "promoted" ? null : family.parent.key);
      expect(patches[1]?.sidebarRoot).toBe(previous === "promoted" ? true : undefined);
    } finally {
      await modal.cleanup();
    }
  },
);

it("excludes the inherited parent when title search omits the off-page source", async () => {
  const { sidebar, family, patches } = await mountFamily({
    activeParent: true,
    destinations: true,
    parentOnly: true,
  });
  const modal = createModalDialogTestFixture();
  try {
    const row = sidebar.findSidebarMenuSessionByKey(family.child.key)!;
    const operation = modal.track(
      runSessionAction(
        sidebar.sessionOrganizer,
        { ...row, key: "agent:main:dashboard:off-page", sessionId: "off-page" },
        { kind: "move-under-session" },
      ),
    );
    const input = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>(".session-parent-picker input");
      expect(el).not.toBeNull();
      return el!;
    });
    input.value = "Archived parent";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await expect
      .poll(() => document.querySelector(".session-parent-picker__results")?.textContent, {
        timeout: 1500,
      })
      .toBe("No eligible sessions found.");
    document
      .querySelector<HTMLButtonElement>(".session-parent-picker .oc-dialog__footer button")!
      .click();
    await operation;
    expect(patches).toHaveLength(0);
  } finally {
    await modal.cleanup();
  }
});

function sessionDrag(sidebar: Awaited<ReturnType<typeof mountFamily>>["sidebar"]) {
  const transfer = createDataTransferStub();
  return (key: string, type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    sidebar
      .querySelector(`[data-session-key="${key}"].sidebar-recent-session`)!
      .dispatchEvent(event);
    return event.defaultPrevented;
  };
}

it.each([false, true])(
  "only accepts a drop back onto the creation parent after promotion (promoted=%s)",
  async (promoted) => {
    const { sidebar, family, patches } = await mountFamily({
      activeParent: true,
      parentOnly: true,
      promoted,
    });
    const drag = sessionDrag(sidebar);
    drag(family.child.key, "dragstart");
    expect(drag(family.parent.key, "dragover")).toBe(promoted);
    expect(drag(family.parent.key, "drop")).toBe(promoted);
    await sidebar.updateComplete;
    if (promoted) {
      await expect
        .poll(() => patches)
        .toEqual([
          expect.objectContaining({
            sidebarParentKey: family.parent.key,
            expectedSidebarRoot: true,
          }),
        ]);
    } else {
      expect(patches).toHaveLength(0);
    }
  },
);

it.each([false, true])(
  "previews eligible parents independently of whether they can be moved (categorized=%s)",
  async (categorizedDestination) => {
    const { sidebar, family, patches } = await mountFamily({
      activeParent: true,
      destinations: true,
      categorizedDestination,
    });
    sidebar.sessionsGrouping = "category";
    await sidebar.updateComplete;
    const drag = sessionDrag(sidebar);
    if (categorizedDestination) {
      drag("agent:main:planning", "dragstart");
      expect(drag(family.child.key, "dragover")).toBe(false);
      drag("agent:main:planning", "dragend");
    }
    drag(family.parent.key, "dragstart");
    expect(drag(family.child.key, "dragover")).toBe(false);
    drag(family.parent.key, "dragend");
    drag(family.child.key, "dragstart");
    expect(drag("agent:main:planning", "dragover")).toBe(true);
    await sidebar.updateComplete;
    expect(
      sidebar
        .querySelector(".sidebar-recent-session--parent-drop")
        ?.getAttribute("data-session-key"),
    ).toBe("agent:main:planning");
    drag("agent:main:planning", "drop");
    await expect
      .poll(() => patches)
      .toEqual([
        expect.objectContaining({ key: family.child.key, sidebarParentKey: "agent:main:planning" }),
      ]);
  },
);

it("restores the chosen parent when undoing a move to top level", async () => {
  const { sidebar, family, patches } = await mountFamily({
    activeParent: true,
    destinations: true,
    chosenParent: true,
  });
  const show = vi.spyOn(toast, "showToast").mockReturnValue(true);
  onTestFinished(() => show.mockRestore());
  const row = sidebar.findSidebarMenuSessionByKey(family.child.key)!;
  await runSessionAction(sidebar.sessionOrganizer, row, { kind: "move-to-top-level" });
  expect(patches[0]).toMatchObject({
    sidebarRoot: true,
    expectedSidebarParentKey: "agent:main:planning",
    expectedSidebarRoot: false,
    expectedArchived: false,
    expectedCategory: null,
  });
  show.mock.calls.at(-1)?.[0].onAction?.();
  await expect
    .poll(() => patches[1])
    .toMatchObject({
      sidebarParentKey: "agent:main:planning",
      expectedSidebarRoot: true,
      expectedCategory: null,
      expectedSidebarParentKey: null,
    });
});

it("retains the existing filing drag on an archived subsession without offering promotion", async () => {
  const { sidebar, family, patches } = await mountFamily({
    activeParent: true,
    chosenParent: true,
    archivedChild: true,
    destinations: true,
  });
  sidebar.sessionsGrouping = "category";
  setSessionsStatusFilter(sidebar.sessionOrganizer, "all");
  const source = await vi.waitFor(() => {
    const el = sidebar.querySelector<HTMLElement>(
      `[data-session-key="${family.child.key}"].sidebar-recent-session`,
    );
    expect(el).toBeTruthy();
    return el!;
  });
  expect(source.draggable).toBe(true);
  const transfer = createDataTransferStub();
  const drag = (el: Element, type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };
  drag(source, "dragstart");
  await sidebar.updateComplete;
  expect(sidebar.querySelector("[data-session-root-drop]")).toBeNull();
  const section = await vi.waitFor(() => {
    const sections = Array.from(sidebar.querySelectorAll("[data-session-section]"));
    expect(sections.map((el) => el.getAttribute("data-session-section"))).toContain(
      "category:Projects",
    );
    return sidebar.querySelector('[data-session-section="category:Projects"]')!;
  });
  const other = sidebar.querySelector('[data-session-section="ungrouped"]')!;
  expect(drag(other, "dragover")).toBe(false);
  expect(sidebar.sessionOrganizer.sessionDropTarget).toBeNull();
  expect(drag(other, "drop")).toBe(false);
  await sidebar.updateComplete;
  expect(patches).toHaveLength(0);
  drag(source, "dragstart");
  drag(section, "dragover");
  drag(section, "drop");
  await expect
    .poll(() => patches[0])
    .toMatchObject({ key: family.child.key, category: "Projects", sidebarRoot: true });
});
