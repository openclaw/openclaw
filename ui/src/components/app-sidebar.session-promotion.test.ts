/* @vitest-environment jsdom */
import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { createGatewayHarness, mountSidebar } from "../test-helpers/app-sidebar.ts";
import { createDataTransferStub } from "../test-helpers/drag-data.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import { createModalDialogTestFixture, submitInputDialog } from "../test-helpers/modal-dialog.ts";
import { createSessionGroup, runSessionAction } from "./session-organizer-menu.runtime.ts";
import "../test-helpers/app-sidebar-suite.ts";
import "./app-sidebar.tsx";

function drag(target: Element, type: string, transfer: ReturnType<typeof createDataTransferStub>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { dataTransfer: { value: transfer } });
  target.dispatchEvent(event);
}

async function mountFamily(
  options: {
    customHome?: boolean;
    activeParent?: boolean;
    neighbour?: boolean;
    research?: boolean;
    beforePatch?: Promise<void>;
  } = {},
) {
  const row = (id: string, updatedAt: number, extra: Partial<GatewaySessionRow>) => ({
    key: `agent:main:${id}`,
    sessionId: `${id}-id`,
    kind: "direct" as const,
    updatedAt,
    ...extra,
  });
  const family: { parent: GatewaySessionRow; child: GatewaySessionRow } = {
    parent: row("parent", 1, {
      label: "Archived parent",
      childSessions: ["agent:main:child"],
      archived: !options.activeParent,
    }),
    child: row("child", 2, {
      label: "Surviving child",
      parentSessionKey: "agent:main:parent",
      spawnedBy: "agent:main:parent",
    }),
  };
  const neighbour = row("neighbour", 3, { label: "Pinned neighbour" });
  const research = row("research", 4, { label: "Research row", category: "Research" });
  if (options.customHome) {
    family.child = row("worktree", 2, {
      createdVia: "operator",
      spawnDepth: 0,
      parentSessionKey: "agent:main:home",
    });
  }
  const patches: Record<string, unknown>[] = [];
  let patchReply: (params: Record<string, unknown>) => Promise<void> = () =>
    options.beforePatch ?? Promise.resolve();
  const request = createGatewayRequestMock(async (method, raw) => {
    const params = isRecord(raw) ? raw : {};
    const { parent, child } = family;
    if (method === "sessions.list") {
      return {
        ...sessionsResult(
          [
            parent,
            child,
            ...(options.neighbour ? [neighbour] : []),
            ...(options.research ? [research] : []),
          ],
          child.updatedAt ?? 1,
        ),
        groups: ["Projects", "Research"],
      };
    }
    if (method === "sessions.describe") {
      const described =
        [parent, neighbour, research].find((candidate) => candidate.key === params.key) ?? child;
      return { session: described };
    }
    if (method === "sessions.groups.list" || method === "sessions.groups.put") {
      return {
        groups: [
          { name: "Projects", position: 0 },
          { name: "Research", position: 1 },
        ],
        sectionOrder: [],
      };
    }
    if (method === "sessions.patch") {
      patches.push(params);
      await patchReply(params);
      family.child = {
        ...child,
        ...(typeof params.sidebarRoot === "boolean" ? { sidebarRoot: params.sidebarRoot } : {}),
        ...(params.category !== undefined
          ? { category: typeof params.category === "string" ? params.category : undefined }
          : {}),
        ...(params.snoozedUntil !== undefined
          ? {
              snoozedUntil:
                typeof params.snoozedUntil === "number" ? params.snoozedUntil : undefined,
            }
          : {}),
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
  const { sidebar, context } = await mountSidebar(
    gateway.gateway,
    sessions,
    "panel",
    options.customHome
      ? {
          defaultId: "main",
          mainKey: "home",
          scope: "per-sender",
          agents: [{ id: "main" }],
        }
      : null,
  );
  sidebar.connected = true;
  sidebar.activeRouteId = "chat";
  sidebar.sessionKey = sessionKey;
  await sidebar.updateComplete;
  return {
    sidebar,
    context,
    sessions,
    family,
    neighbour,
    patches,
    holdPatches: (reply: (params: Record<string, unknown>) => Promise<void>) => {
      patchReply = reply;
    },
  };
}

it("files a worktree linked to custom Home without promoting it", async () => {
  const { sidebar, family, patches } = await mountFamily({ customHome: true });
  const row = sidebar.findSidebarSessionByKey(family.child.key)!;
  expect(row.isChild).toBe(false);
  await sidebar.sessionOrganizer.assignSessionCategory(row, "Projects");
  expect(patches[0]?.category).toBe("Projects");
  expect(patches[0]).not.toHaveProperty("sidebarRoot");
});

it("offers promotion and child drops when the original parent is archived", async () => {
  const { sidebar, family } = await mountFamily();
  const row = sidebar.findSidebarMenuSessionByKey(family.child.key)!;
  expect(row.isChild).toBe(false);
  sidebar.sessionOrganizer.startSessionDrag(row);
  expect(sidebar.sessionOrganizer.isDraggingChildSession).toBe(true);
  sidebar.sessionOrganizer.finishSessionDrag();
  sidebar.sidebarMenus.openSessionMenu(row, 0, 0);
  await expect
    .poll(() => sidebar.querySelector('[data-value="move-to-top-level"]')?.textContent)
    .toContain("Move to top level");
});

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
          expectedSidebarParentKey: null,
          expectedSidebarRoot: false,
          expectedArchived: false,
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

it("keeps a saved pin through a demotion, a refused move, and a newer pin order", async () => {
  const { sidebar, sessions, family, neighbour, patches, holdPatches } = await mountFamily({
    neighbour: true,
    research: true,
  });
  const key = family.child.key;
  const pin = `session:${key}`;
  sidebar.sidebarEntries = [pin];
  const placements = () =>
    [...sidebar.querySelectorAll(`.sidebar-recent-session[data-session-key="${key}"]`)].map(
      (row) => row.closest<HTMLElement>("[data-session-section]")?.dataset.sessionSection,
    );
  const placementsAfter = async (sidebarRoot: boolean) => {
    await sessions.patch(key, { sidebarRoot });
    await sidebar.updateComplete;
    return placements();
  };
  const control = () =>
    sidebar.querySelector<HTMLElement>(`[data-session-key="${key}"] [data-sidebar-session-menu]`);
  sidebar.onUpdateSidebarEntries = (entries) => {
    sidebar.sidebarEntries = entries;
  };
  expect(await placementsAfter(true)).toEqual(["pinned"]);
  expect(await placementsAfter(false)).toEqual(["ungrouped"]);
  expect(await placementsAfter(true)).toEqual(["pinned"]);

  control()!.focus();
  const pending = Promise.withResolvers<void>();
  holdPatches(() => pending.promise);
  const refusedMove = runSessionAction(
    sidebar.sessionOrganizer,
    sidebar.findSidebarMenuSessionByKey(key)!,
    { kind: "move-to-group", category: "Projects" },
    control(),
  );
  await expect.poll(placements).toEqual(["category:Projects"]);
  expect(sidebar.sidebarEntries).toEqual([pin]);
  expect(patches.at(-1)).toMatchObject({
    key,
    category: "Projects",
    expectedSessionId: family.child.sessionId,
  });
  pending.reject(
    new GatewayProtocolRequestError({
      code: "FORBIDDEN",
      message: "This session could not be moved.",
    }),
  );
  await refusedMove.catch(() => undefined);
  await sidebar.updateComplete;
  expect(placements()).toEqual(["pinned"]);
  expect(sidebar.sidebarEntries).toEqual([pin]);
  expect(document.activeElement).toBe(control());

  const neighbourPin = `session:${neighbour.key}`;
  sidebar.sidebarEntries = [pin, neighbourPin];
  await sidebar.updateComplete;
  const gate = Promise.withResolvers<void>();
  holdPatches(() => gate.promise);
  const previewed = () =>
    sidebar.querySelector<HTMLElement>(
      `[data-session-section="category:Projects"] [data-session-key="${key}"]`,
    );
  const confirmedMove = runSessionAction(
    sidebar.sessionOrganizer,
    sidebar.findSidebarMenuSessionByKey(key)!,
    { kind: "move-to-group", category: "Projects" },
    control(),
  );
  await expect.poll(previewed).not.toBeNull();
  const transfer = createDataTransferStub();
  drag(previewed()!, "dragstart", transfer);
  const neighbourRow = sidebar.querySelector(
    `[data-session-section="pinned"] [data-session-key="${neighbour.key}"]`,
  )!;
  drag(neighbourRow, "dragover", transfer);
  drag(neighbourRow, "drop", transfer);
  expect(sidebar.sidebarEntries).toEqual([neighbourPin, pin]);
  await expect.poll(placements).toEqual(["pinned"]);
  gate.resolve();
  await confirmedMove;
  await sidebar.updateComplete;
  expect(sidebar.sidebarEntries).toEqual([neighbourPin, pin]);
  expect(placements()).toEqual(["pinned"]);
});

it("previews a dragged pin in its destination and preserves intent on overlapping drops", async () => {
  const { sidebar, sessions, family, neighbour, patches, holdPatches } = await mountFamily({
    neighbour: true,
    research: true,
  });
  const key = family.child.key;
  const pin = `session:${key}`;
  const neighbourPin = `session:${neighbour.key}`;
  const control = () =>
    sidebar.querySelector<HTMLElement>(`[data-session-key="${key}"] [data-sidebar-session-menu]`);
  const inSection = (section: string) =>
    sidebar.querySelector<HTMLElement>(
      `[data-session-section="${section}"] [data-session-key="${key}"]`,
    );
  const placements = () =>
    [...sidebar.querySelectorAll(`.sidebar-recent-session[data-session-key="${key}"]`)].map(
      (row) => row.closest<HTMLElement>("[data-session-section]")?.dataset.sessionSection,
    );
  const startMove = (category: string) =>
    runSessionAction(
      sidebar.sessionOrganizer,
      sidebar.findSidebarMenuSessionByKey(key)!,
      { kind: "move-to-group", category },
      control(),
    );
  const dragFromTo = (fromSection: string, toSection: string) => {
    const transfer = createDataTransferStub();
    drag(inSection(fromSection)!, "dragstart", transfer);
    const target = sidebar.querySelector<HTMLElement>(`[data-session-section="${toSection}"]`)!;
    drag(target, "dragover", transfer);
    drag(target, "drop", transfer);
  };
  sidebar.onUpdateSidebarEntries = (entries) => {
    sidebar.sidebarEntries = entries;
  };
  sidebar.setSessionsEmptyGroupsMode("never");
  await sessions.patch(key, { sidebarRoot: true });
  sidebar.sidebarEntries = [pin, neighbourPin];
  await sidebar.updateComplete;

  const dragReply = Promise.withResolvers<void>();
  holdPatches(() => dragReply.promise);
  dragFromTo("pinned", "category:Projects");
  await expect.poll(placements).toEqual(["category:Projects"]);
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  dragReply.resolve();
  await expect.poll(() => sidebar.sidebarEntries).toEqual([neighbourPin]);
  await sidebar.updateComplete;
  expect(placements()).toEqual(["category:Projects"]);

  holdPatches(() => Promise.resolve());
  await sessions.patch(key, { sidebarRoot: true, category: "Research" });
  sidebar.sidebarEntries = [pin, neighbourPin];
  await sidebar.updateComplete;
  const headerReply = Promise.withResolvers<void>();
  holdPatches(() => headerReply.promise);
  const headerMove = startMove("Projects");
  await expect.poll(() => inSection("category:Projects")).not.toBeNull();
  dragFromTo("category:Projects", "pinned");
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  await expect.poll(placements).toEqual(["pinned"]);
  headerReply.resolve();
  await headerMove;
  await sidebar.updateComplete;
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  expect(placements()).toEqual(["pinned"]);

  holdPatches(() => Promise.resolve());
  await sessions.patch(key, { sidebarRoot: true, category: "Research" });
  sidebar.sidebarEntries = [pin, neighbourPin];
  await sidebar.updateComplete;
  const firstReply = Promise.withResolvers<void>();
  const secondReply = Promise.withResolvers<void>();
  holdPatches((params) =>
    params.category === "Projects" ? firstReply.promise : secondReply.promise,
  );
  const firstMove = startMove("Projects");
  await expect.poll(() => inSection("category:Projects")).not.toBeNull();
  dragFromTo("category:Projects", "category:Research");
  firstReply.reject(
    new GatewayProtocolRequestError({
      code: "FORBIDDEN",
      message: "This session could not be moved.",
    }),
  );
  await firstMove.catch(() => undefined);
  await expect.poll(() => patches.at(-1)).toMatchObject({ key, category: "Research" });
  secondReply.resolve();
  await expect.poll(() => sidebar.sidebarEntries).toEqual([neighbourPin]);
  await sidebar.updateComplete;
  expect(placements()).toEqual(["category:Research"]);

  holdPatches(() => Promise.resolve());
  await sessions.patch(key, { sidebarRoot: true, category: "Research" });
  sidebar.sidebarEntries = [pin, neighbourPin];
  await sidebar.updateComplete;
  const repeatReply = Promise.withResolvers<void>();
  holdPatches(() => repeatReply.promise);
  const patchCountBeforeRepeat = patches.length;
  const repeatMove = startMove("Projects");
  await expect.poll(() => inSection("category:Projects")).not.toBeNull();
  dragFromTo("category:Projects", "category:Projects");
  await startMove("Projects");
  expect(patches.length).toBe(patchCountBeforeRepeat + 1);
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  repeatReply.reject(
    new GatewayProtocolRequestError({
      code: "FORBIDDEN",
      message: "This session could not be moved.",
    }),
  );
  await repeatMove.catch(() => undefined);
  await settleLitElement(sidebar);
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  expect(placements()).toEqual(["pinned"]);

  const repinFirst = Promise.withResolvers<void>();
  const repinSecond = Promise.withResolvers<void>();
  let repinAttempt = 0;
  holdPatches(() => (repinAttempt++ === 0 ? repinFirst.promise : repinSecond.promise));
  const moveBeforeRepin = startMove("Projects");
  await expect.poll(() => inSection("category:Projects")).not.toBeNull();
  dragFromTo("category:Projects", "pinned");
  await expect.poll(placements).toEqual(["pinned"]);
  const moveAfterRepin = startMove("Projects");
  await expect.poll(() => inSection("category:Projects")).not.toBeNull();
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  repinFirst.reject(
    new GatewayProtocolRequestError({
      code: "FORBIDDEN",
      message: "First move refused.",
    }),
  );
  await moveBeforeRepin.catch(() => undefined);
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  repinSecond.reject(
    new GatewayProtocolRequestError({
      code: "FORBIDDEN",
      message: "Second move refused.",
    }),
  );
  await moveAfterRepin.catch(() => undefined);
  await sidebar.updateComplete;
  expect(sidebar.sidebarEntries).toEqual([pin, neighbourPin]);
  expect(placements()).toEqual(["pinned"]);
});

it("captures only settled placement while a pinned move previews its destination", async () => {
  const { sidebar, context, sessions, family, neighbour, holdPatches } = await mountFamily({
    customHome: true,
    neighbour: true,
  });
  Object.assign(context.plugins, { registryStatus: "complete" });
  const key = family.child.key;
  const pin = `session:${key}`;
  const neighbourPin = `session:${neighbour.key}`;
  const places = () =>
    sidebar
      .captureSidebarSnapshot()
      ?.sections.flatMap((section) => section.rows.map((row) => row.key)) ?? [];
  const pinned = () => sidebar.captureSidebarSnapshot()?.pinnedSessions.map((row) => row.key) ?? [];

  sidebar.onUpdateSidebarEntries = (entries) => {
    sidebar.sidebarEntries = entries;
  };
  sidebar.setSessionsEmptyGroupsMode("never");
  await sessions.patch(key, { sidebarRoot: true });
  sidebar.sidebarEntries = [pin, neighbourPin];
  await sidebar.updateComplete;
  expect(pinned()).toEqual([key, neighbour.key]);
  expect(places()).not.toContain(key);

  const reply = Promise.withResolvers<void>();
  holdPatches(() => reply.promise);
  const move = runSessionAction(
    sidebar.sessionOrganizer,
    sidebar.findSidebarMenuSessionByKey(key)!,
    { kind: "move-to-group", category: "Projects" },
    sidebar.querySelector<HTMLElement>(`[data-session-key="${key}"] [data-sidebar-session-menu]`),
  );
  await expect
    .poll(() =>
      sidebar.querySelector(
        `[data-session-section="category:Projects"] [data-session-key="${key}"]`,
      ),
    )
    .not.toBeNull();
  expect(sidebar.captureSidebarSnapshot()).toBeNull();
  reply.resolve();
  await move;
  await sidebar.updateComplete;
  expect(pinned()).toEqual([neighbour.key]);
  expect(places()).toEqual([key]);
});

it("keeps a snoozed chat's saved pin slot when dragged between groups under All", async () => {
  const { sidebar, sessions, family, neighbour } = await mountFamily({
    neighbour: true,
    research: true,
  });
  const key = family.child.key;
  const pin = `session:${key}`;
  const neighbourPin = `session:${neighbour.key}`;
  const pinnedKeys = () =>
    [
      ...sidebar.querySelectorAll<HTMLElement>(
        '[data-session-section="pinned"] .sidebar-recent-session',
      ),
    ].map(({ dataset }) => dataset.sessionKey);
  const inSection = (section: string) =>
    sidebar.querySelector<HTMLElement>(
      `[data-session-section="${section}"] [data-session-key="${key}"]`,
    );

  sidebar.onUpdateSidebarEntries = (entries) => {
    sidebar.sidebarEntries = entries;
  };
  sidebar.setSessionsEmptyGroupsMode("never");
  await sessions.patch(key, {
    sidebarRoot: true,
    category: "Research",
    snoozedUntil: Date.now() + 60 * 60 * 1000,
  });
  sidebar.sidebarEntries = [neighbourPin, pin];
  sidebar.sessionsStatusFilter = "all";
  await sidebar.updateComplete;
  expect(pinnedKeys()).toEqual([neighbour.key]);
  expect(inSection("category:Research")).not.toBeNull();

  const transfer = createDataTransferStub();
  drag(inSection("category:Research")!, "dragstart", transfer);
  const target = sidebar.querySelector<HTMLElement>('[data-session-section="category:Projects"]')!;
  drag(target, "dragover", transfer);
  drag(target, "drop", transfer);
  await expect.poll(() => inSection("category:Projects")).not.toBeNull();
  await sidebar.updateComplete;
  expect(sidebar.sidebarEntries).toEqual([neighbourPin, pin]);

  await sessions.patch(key, { snoozedUntil: null });
  await sidebar.updateComplete;
  expect(sidebar.sidebarEntries).toEqual([neighbourPin, pin]);
  expect(pinnedKeys()).toEqual([neighbour.key, key]);
  expect(inSection("category:Projects")).toBeNull();
});
