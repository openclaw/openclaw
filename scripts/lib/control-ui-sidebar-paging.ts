import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { writeSessionEntry } from "../../src/config/sessions/session-accessor.sqlite-entry-store.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../src/state/openclaw-agent-db.js";
import type { OpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";
import type { SessionListOptions } from "../../ui/src/lib/sessions/session-types.ts";
import { evaluateControlUiContext } from "../../ui/src/test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import { createControlUiPaneRuntimeTestAdapterScript } from "../../ui/src/test-helpers/control-ui-pane-runtime.test-support.ts";
import { launchControlUiObservationBrowser } from "./control-ui-observation-browser.ts";

export const sidebarPagingKeys = {
  first: "agent:main:dashboard:00000001-1659-4000-8000-000000000001",
  second: "agent:main:dashboard:00000002-1659-4000-8000-000000000001",
  older: "agent:main:dashboard:00000003-1659-4000-8000-000000000001",
  olderOther: "agent:main:dashboard:00000004-1659-4000-8000-000000000001",
  olderWork: "agent:main:dashboard:00000005-1659-4000-8000-000000000001",
  child: "agent:main:dashboard:00000006-1659-4000-8000-000000000001",
  pinned: "agent:main:dashboard:00000007-1659-4000-8000-000000000001",
};

export async function seedSidebarPagingSessions(
  owner: OpenClawTestInstance,
  count: number,
  ownerProfileId: string,
) {
  assert.ok(count >= 100, "sidebar fixture needs at least 100 sessions");
  const now = Date.now();
  const targets = Object.values(sidebarPagingKeys);
  const keys = Array.from({ length: count }, (_, index) =>
    index < 2
      ? targets[index]!
      : index === 7
        ? sidebarPagingKeys.child
        : index === count - 1
          ? targets[2]!
          : index === count - 2
            ? targets[3]!
            : index === count - 3
              ? targets[4]!
              : index === count - 4
                ? sidebarPagingKeys.pinned
                : `agent:main:${index >= 80 && index < count - 4 ? "subagent" : "dashboard"}:${randomUUID()}`,
  );
  const sessionIds = keys.map(() => randomUUID());
  runOpenClawAgentWriteTransaction(
    (database) => {
      for (let index = 0; index < count; index++) {
        const hidden = index >= 80 && index < count - 4;
        const key = keys[index]!;
        const parentIndex =
          index === 7
            ? 80
            : hidden && index < 88
              ? 0
              : hidden && index < 4288
                ? count - 4
                : hidden
                  ? 42 + (index % 38)
                  : undefined;
        writeSessionEntry(database, key, {
          sessionId: sessionIds[index]!,
          updatedAt: now - index * 1_000,
          createdAt:
            now - count * 2_000 + (index === 7 ? count * 2 : hidden ? count + index : index),
          ...(parentIndex !== undefined
            ? {
                spawnedBy: keys[parentIndex],
                spawnedBySessionId: sessionIds[parentIndex],
                parentSessionKey: keys[parentIndex],
                parentSessionId: sessionIds[parentIndex],
                spawnDepth: index === 7 ? 2 : 1,
              }
            : {}),
          lastReadAt: now,
          lastInteractionAt: now - index * 1_000,
          label:
            index === 0
              ? "Inbox current"
              : index === 1
                ? "Design current"
                : index === count - 1
                  ? "Inbox older"
                  : index === count - 2
                    ? "Other older"
                    : index === count - 3
                      ? "Coding older"
                      : index === count - 4
                        ? "Saved investigation"
                        : `Synthetic ${hidden ? "worker" : "conversation"} ${index}`,
          category:
            index === 0 || index === count - 1
              ? "Inbox"
              : index === 1
                ? "Design"
                : index >= 22 && index < 42
                  ? "Research"
                  : undefined,
          ...((index >= 2 && index < 22) || index === count - 3
            ? { execNode: "synthetic-coding-node" }
            : {}),
          visibility: "shared",
          createdVia: hidden ? "spawn" : "operator",
          createdActor:
            index === 22
              ? { type: "agent", id: "main" }
              : { type: "human", id: ownerProfileId, source: "profile" },
          status: "done",
          ...(index === count - 4 ? { pinnedAt: now } : {}),
        });
      }
    },
    { agentId: "main", env: owner.env },
  );
  await closeOpenClawAgentDatabasesAsync(owner.stateDir);
  return {
    count,
    viewerOwned: count - 1,
    hidden: count - 84,
    offPagePinWorkers: Math.min(count - 92, 4200),
    firstSessionId: sessionIds[0]!,
    secondSessionId: sessionIds[1]!,
  };
}

type PagingPane = HTMLElement & {
  sessionKey: string;
  transcriptLoading: boolean;
  state?: { chatMessages: unknown[] };
};
type PointerProbe = { start: number; elapsed: number | null };

declare global {
  interface Window {
    sidebarPagingSwitchProbe: PointerProbe;
    sidebarPagingMoreProbe: PointerProbe;
  }
}

type PagingRpc = {
  offset: number;
  query: SessionListOptions;
  rows?: number;
  hasMore?: boolean;
  ok?: boolean;
};
function observePages(page: Page) {
  const requests: PagingRpc[] = [];
  const pending = new Map<string, PagingRpc>();
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      if (frame.method === "sessions.list" && frame.params?.source === "sidebar") {
        const record = {
          offset: Number(frame.params.offset ?? 0),
          query: {
            ...frame.params,
            archivedFilter:
              frame.params.archived === "all"
                ? "all"
                : frame.params.archived
                  ? "archived"
                  : "active",
          },
        };
        requests.push(record);
        pending.set(frame.id, record);
      }
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      const record = pending.get(frame.id);
      if (record) {
        record.ok = frame.ok;
        record.rows = frame.payload?.sessions?.length;
        record.hasMore = frame.payload?.hasMore;
        pending.delete(frame.id);
      }
    });
  });
  return { requests, pending };
}

async function retainedListRows(page: Page, requests: PagingRpc[]) {
  return evaluateControlUiContext(
    page,
    ({ sessions }, queries) => {
      const windows = new Set([sessions.state.result]);
      for (const query of queries) {
        windows.add(sessions.listSnapshot(query).result);
      }
      const keys = new Set<string>();
      for (const result of windows) {
        for (const row of result?.sessions ?? []) {
          keys.add(row.key);
        }
      }
      return keys.size;
    },
    requests.map(({ query }) => query),
  );
}

export async function runSidebarPagingSample(params: {
  owner: OpenClawTestInstance;
  sampleDir: string;
  width?: number;
  cpuThrottle?: number;
  section?: string;
  profile?: boolean;
}) {
  const { owner, sampleDir } = params;
  const section = params.section ?? "category:Inbox";
  const older =
    section === "work"
      ? sidebarPagingKeys.olderWork
      : section === "ungrouped"
        ? sidebarPagingKeys.olderOther
        : sidebarPagingKeys.older;
  const handoff = await owner.cli(["--no-color", "dashboard", "--json"]);
  assert.equal(handoff.code, 0, "dashboard handoff");
  const baseUrl = `http://127.0.0.1:${owner.port}/`;
  const url = new URL(controlUiSessionUrl(baseUrl, sidebarPagingKeys.first));
  url.hash = new URL(JSON.parse(handoff.stdout).browserUrl).hash;
  const browser = await launchControlUiObservationBrowser({
    viewport: { width: params.width ?? 1440, height: 1000 },
    artifactDir: sampleDir,
    artifactPrefix: "sidebar",
    colorScheme: "light",
    args: ["--disable-smooth-scrolling"],
  });
  let page: Page | undefined;
  let observedPages: ReturnType<typeof observePages> | undefined;
  let phase = "browser setup";
  try {
    await browser.context.addInitScript({ content: createControlUiPaneRuntimeTestAdapterScript() });
    await browser.context.addInitScript("globalThis.__name = (fn) => fn");
    page = await browser.context.newPage();
    const activePage = page;
    const cpuThrottle = params.cpuThrottle ?? 1;
    if (cpuThrottle > 1) {
      const cdp = await browser.context.newCDPSession(activePage);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle });
    }
    const rpc = observePages(activePage);
    observedPages = rpc;
    activePage.on(
      "pageerror",
      (error) => void writeFile(path.join(sampleDir, "page-error.txt"), String(error)),
    );
    await activePage.addInitScript(() => {
      localStorage.setItem("openclaw:sidebar:sessions:grouping", "category");
      localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "updated");
      localStorage.setItem("openclaw:sidebar:sessions:collapsed-sections", "[]");
      localStorage.setItem(
        "openclaw:control-ui:community-invite:v2",
        JSON.stringify({ dismissedAtMs: Date.now() }),
      );
    });
    await activePage.goto(url.toString());
    const login = activePage.getByRole("link", { name: "Log in", exact: true });
    if (await login.count()) {
      await login.click();
    }
    await waitForControlUiGatewayReady(activePage, 120_000);
    const sidebar = activePage.locator("openclaw-app-sidebar");
    const group = (id: string) => sidebar.locator(`[data-session-section="${id}"]`);
    const sessionRow = (key: string) => sidebar.locator(`[data-session-key="${key}"]`).first();
    const settle = async () => {
      await activePage.waitForFunction(
        () =>
          !Array.from(
            document.querySelectorAll("openclaw-app-sidebar .sidebar-session-pagination__button"),
          ).some((button) => button.getAttribute("aria-busy") === "true"),
        null,
        { timeout: 120_000 },
      );
      for (let i = 0; i < 600 && rpc.pending.size; i++) {
        await activePage.waitForTimeout(100);
      }
      assert.equal(rpc.pending.size, 0, "sidebar requests settled");
      await activePage.evaluate(() => new Promise(requestAnimationFrame));
    };
    await sessionRow(sidebarPagingKeys.first).waitFor();
    await sessionRow(sidebarPagingKeys.second).waitFor();
    phase = "My sessions owner filter";
    await sidebar.locator(".sidebar-session-owner-filter .picker-select__trigger").click();
    await activePage.getByRole("option", { name: "My sessions", exact: true }).click();
    await settle();
    const viewer = await evaluateControlUiContext(
      activePage,
      ({ gateway }) => gateway.snapshot.selfUser?.id,
    );
    assert.ok(
      viewer && rpc.requests.some(({ query }) => query.ownerId === viewer),
      "My sessions uses the authenticated owner's query",
    );
    await evaluateControlUiContext(
      activePage,
      ({ navigation }, entry) => navigation.update({ sidebarEntries: [entry] }),
      `session:${sidebarPagingKeys.pinned}`,
    );
    await sidebar
      .locator('[data-session-section="pinned"]')
      .locator(`[data-session-key="${sidebarPagingKeys.pinned}"]`)
      .waitFor();
    const markerFor = (key: string) =>
      key === sidebarPagingKeys.first ? "Alpha turn" : "Bravo turn";
    const ready = async (key: string) => {
      await activePage.waitForFunction(
        ({ target, marker }) => {
          const pane = document.querySelector<PagingPane>(
            "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
          );
          return (
            pane?.sessionKey === target &&
            !pane.transcriptLoading &&
            (pane.state?.chatMessages.length ?? 0) > 0 &&
            pane.textContent?.includes(marker)
          );
        },
        { target: key, marker: markerFor(key) },
        { timeout: 60_000 },
      );
    };
    phase = "warm transcripts";
    await ready(sidebarPagingKeys.first);
    await sessionRow(sidebarPagingKeys.second).click();
    await ready(sidebarPagingKeys.second);
    await sessionRow(sidebarPagingKeys.first).click();
    await ready(sidebarPagingKeys.first);
    await settle();
    const profiler = params.profile
      ? await activePage.context().newCDPSession(activePage)
      : undefined;
    if (profiler) {
      await profiler.send("Profiler.enable");
      await profiler.send("Profiler.start");
    }
    const viewportSettled = () =>
      activePage.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
    const siblingSection = section === "work" ? "category:Inbox" : "work";
    const siblingRows = async () => {
      const saved = await group(siblingSection).evaluateHandle((element) => {
        const positions: Array<{ element: HTMLElement; top: number; left: number }> = [];
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          if (ancestor.scrollHeight > ancestor.clientHeight) {
            positions.push({
              element: ancestor,
              top: ancestor.scrollTop,
              left: ancestor.scrollLeft,
            });
          }
        }
        return positions;
      });
      try {
        await group(siblingSection).scrollIntoViewIfNeeded();
        await viewportSettled();
        const keys = await group(siblingSection)
          .locator("[data-session-key]")
          .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-key")));
        assert.ok(
          keys.length > 0,
          "the bounded sibling group is observed, not an empty virtual window",
        );
        return keys;
      } finally {
        await saved.evaluate((positions) => {
          for (const position of positions) {
            position.element.scrollTo(position.left, position.top);
          }
        });
        await saved.dispose();
        await viewportSettled();
      }
    };
    const siblings = await siblingRows();
    await settle();
    const before = await retainedListRows(activePage, rpc.requests);
    const clicks: Array<{
      pointerToVisibleMs: number;
      automationMs: number;
      pages: PagingRpc[];
      retained: number;
      anchorShiftPx: number;
    }> = [];
    await activePage.screenshot({ path: path.join(sampleDir, "before-click.png") });
    while (!(await sessionRow(older).count()) && clicks.length < 40) {
      phase = `Show more ${section} click ${clicks.length + 1}`;
      const more = group(section).getByRole("button", { name: "Show more", exact: true });
      assert.equal(await more.count(), 1, "older requested-group row stays reachable");
      await more.scrollIntoViewIfNeeded();
      const anchor = await group(section)
        .locator("[data-session-key]")
        .evaluateAll((rows) => {
          const visible = rows.find((row) => {
            const rect = row.getBoundingClientRect();
            return rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight;
          });
          return visible
            ? {
                key: visible.getAttribute("data-session-key"),
                top: visible.getBoundingClientRect().top,
              }
            : null;
        });
      assert.ok(anchor?.key, "clicked group has a visible anchor");
      await activePage.evaluate((id) => {
        const probe: PointerProbe = { start: 0, elapsed: null };
        window.sidebarPagingMoreProbe = probe;
        const selector = `[data-session-section="${id}"]`;
        const initial = document.querySelector(selector)!;
        const previousKeys = new Set(
          Array.from(initial.querySelectorAll("[data-session-key]"), (row) =>
            row.getAttribute("data-session-key"),
          ),
        );
        document.addEventListener(
          "pointerdown",
          (event) => {
            probe.start = event.timeStamp;
            const tick = () => {
              const root = document.querySelector(selector);
              const revealed =
                root &&
                Array.from(root.querySelectorAll("[data-session-key]")).some((row) => {
                  if (previousKeys.has(row.getAttribute("data-session-key"))) {
                    return false;
                  }
                  const rect = row.getBoundingClientRect();
                  const style = getComputedStyle(row);
                  return (
                    rect.height > 0 &&
                    rect.bottom > 0 &&
                    rect.top < innerHeight &&
                    style.visibility !== "hidden" &&
                    Number(style.opacity) > 0
                  );
                });
              if (
                root &&
                (revealed || !root.querySelector(".sidebar-session-pagination__button"))
              ) {
                probe.elapsed = performance.now() - probe.start;
              } else {
                requestAnimationFrame(tick);
              }
            };
            requestAnimationFrame(tick);
          },
          { capture: true, once: true },
        );
      }, section);
      const requestStart = rpc.requests.length;
      const started = Date.now();
      await more.click();
      await settle();
      const automationMs = Date.now() - started;
      await activePage.waitForFunction(() => window.sidebarPagingMoreProbe.elapsed !== null);
      const pointerToVisibleMs = await activePage.evaluate(
        () => window.sidebarPagingMoreProbe.elapsed,
      );
      assert.ok(pointerToVisibleMs !== null);
      const anchorAfter = await sessionRow(anchor.key).boundingBox();
      assert.ok(anchorAfter, "clicked group's existing row stays mounted");
      const anchorShiftPx = Math.abs(anchorAfter.y - anchor.top);
      assert.ok(anchorShiftPx <= 1, `clicked-group viewport shifted ${anchorShiftPx}px`);
      clicks.push({
        pointerToVisibleMs,
        automationMs,
        pages: rpc.requests.slice(requestStart),
        retained: await retainedListRows(activePage, rpc.requests),
        anchorShiftPx,
      });
      assert.deepEqual(await siblingRows(), siblings, "sibling membership and order");
    }
    assert.equal(await sessionRow(older).count(), 1, "older requested-group session reached");
    const after = await retainedListRows(activePage, rpc.requests);
    assert.equal(
      await group(section).getByRole("button", { name: "Show more", exact: true }).count(),
      0,
      "requested group is exhausted",
    );
    if (section === "work" || section === "ungrouped") {
      assert.ok(clicks.length > 1, "held rows are revealed before the older row");
      assert.equal(clicks[0]!.pages.length, 0, "held reveal does not read a page");
      assert.equal(clicks[0]!.retained, before, "held reveal does not grow retained rows");
    }
    await activePage.screenshot({ path: path.join(sampleDir, "after-click.png") });
    const switches: number[] = [];
    for (let index = 0; index < 10; index++) {
      phase = `warm switch ${index + 1}`;
      const key = index % 2 ? sidebarPagingKeys.first : sidebarPagingKeys.second;
      await activePage.evaluate(
        ({ target, marker }) => {
          const probe: PointerProbe = { start: 0, elapsed: null };
          window.sidebarPagingSwitchProbe = probe;
          document.addEventListener(
            "pointerdown",
            (event) => {
              probe.start = event.timeStamp;
              const tick = () => {
                const pane = document.querySelector<PagingPane>(
                  "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
                );
                if (
                  pane?.sessionKey === target &&
                  !pane.transcriptLoading &&
                  (pane.state?.chatMessages.length ?? 0) > 0 &&
                  pane.textContent?.includes(marker)
                ) {
                  probe.elapsed = performance.now() - probe.start;
                } else {
                  requestAnimationFrame(tick);
                }
              };
              requestAnimationFrame(tick);
            },
            { capture: true, once: true },
          );
        },
        { target: key, marker: markerFor(key) },
      );
      await sessionRow(key).click();
      await ready(key);
      await activePage.waitForFunction(() => window.sidebarPagingSwitchProbe.elapsed !== null);
      const elapsed = await activePage.evaluate(() => window.sidebarPagingSwitchProbe.elapsed);
      assert.ok(elapsed !== null);
      switches.push(elapsed);
    }
    if (profiler) {
      const { profile } = await profiler.send("Profiler.stop");
      await writeFile(path.join(sampleDir, "sidebar.cpuprofile"), JSON.stringify(profile));
      await profiler.detach();
    }
    const timing = {
      section,
      rowCountScope:
        "distinct session keys in the primary and observed sidebar list windows; excludes descriptor caches",
      profiled: params.profile === true,
      entryScripts: await activePage
        .locator("script[src]")
        .evaluateAll((scripts) => scripts.map((script) => script.getAttribute("src"))),
      before,
      after,
      clicks,
      fetchClick: clicks.find((click) => click.pages.length > 0),
      switches,
    };
    await writeFile(
      path.join(sampleDir, "timing-result.json"),
      JSON.stringify({ ...timing, timingOnly: true }, null, 2),
    );
    const opened = (target: string) =>
      activePage.waitForFunction((key) => {
        const pane = document.querySelector<PagingPane>(
          "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
        );
        return pane?.sessionKey === key && !pane.transcriptLoading;
      }, target);
    phase = "child navigation";
    const branch = sidebar.locator(`[data-child-session-toggle="${sidebarPagingKeys.first}"]`);
    await branch.waitFor();
    if ((await branch.getAttribute("aria-expanded")) !== "true") {
      await branch.click();
    }
    await sessionRow(sidebarPagingKeys.child).waitFor();
    await sessionRow(sidebarPagingKeys.child).click();
    await opened(sidebarPagingKeys.child);
    phase = "older-session navigation";
    await group(section).evaluate((element) => element.scrollIntoView({ block: "end" }));
    await viewportSettled();
    await sessionRow(older).click();
    await opened(older);
    const result = {
      ...timing,
      childNavigation: true,
      olderNavigation: true,
      finalRows: await retainedListRows(activePage, rpc.requests),
      allPages: rpc.requests,
    };
    await writeFile(path.join(sampleDir, "sidebar-result.json"), JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    await writeFile(
      path.join(sampleDir, "failure.txt"),
      `${phase}\n${error instanceof Error ? error.stack : String(error)}`,
    );
    if (observedPages) {
      await writeFile(
        path.join(sampleDir, "paging-requests.json"),
        JSON.stringify(
          {
            requests: observedPages.requests,
            pending: [...observedPages.pending.keys()],
          },
          null,
          2,
        ),
      );
    }
    if (page) {
      await page
        .screenshot({ path: path.join(sampleDir, "failure.png") })
        .catch((captureError: unknown) =>
          writeFile(path.join(sampleDir, "capture-error.txt"), String(captureError)),
        );
      const observed = await page
        .evaluate(() => ({
          more: window.sidebarPagingMoreProbe,
          switch: window.sidebarPagingSwitchProbe,
          sections: Array.from(document.querySelectorAll("[data-session-section]"), (element) => ({
            id: element.getAttribute("data-session-section"),
            rows: Array.from(element.querySelectorAll("[data-session-key]"), (row) =>
              row.getAttribute("data-session-key"),
            ),
            buttons: Array.from(
              element.querySelectorAll(".sidebar-session-pagination__button"),
              (button) => ({ text: button.textContent, busy: button.getAttribute("aria-busy") }),
            ),
          })),
        }))
        .catch((captureError: unknown) => ({ error: String(captureError) }));
      await writeFile(path.join(sampleDir, "failure.json"), JSON.stringify(observed, null, 2));
    }
    throw error;
  } finally {
    await browser.close();
  }
}
