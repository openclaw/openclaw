import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import type { DashboardReturnEntry, DashboardReturnRequest } from "./gallery-return.ts";
import { DashboardsView } from "./view.tsx";
import "../../styles.css";

it("keeps the adjacent author’s dashboard reachable without reading offscreen rows", async () => {
  await page.viewport(1280, 850);
  const untouched = vi.fn();
  const rows = Array.from({ length: 200 }, (_, i): GatewaySessionRow => ({
    get key() {
      if (i === 100) {
        untouched();
      }
      return `agent:main:gallery-${i}`;
    },
    displayName: `Board ${i}`,
    kind: "direct",
    updatedAt: 200 - i,
    agentId: i < 198 ? "first" : i === 198 ? "previous" : "last",
  }));
  const [result, setResult] = createSignal(sessionsResult(rows));
  const { container, unmount } = mountSolid(() => (
    <div class="content" style={{ height: "500px", overflow: "auto" }}>
      <DashboardsView
        data={{
          result: result(),
          error: null,
          basePath: "",
          fallbackAgentId: "main",
          agents: [],
          mainKey: "main",
          globalScope: false,
        }}
        filters={{ view: "list", group: "author", sort: "updated", ownerIds: [], query: "" }}
        handlers={{ onFilterChange: () => {} }}
      />
    </div>
  ));
  onTestFinished(unmount);
  const link = (i: number) =>
    container.querySelector<HTMLAnchorElement>(
      `[data-dashboard-session="agent:main:gallery-${i}"] a`,
    );
  await expect.poll(() => link(199)).not.toBeNull();
  expect(link(198)).toBeNull();
  untouched.mockClear();
  link(199)!.focus({ preventScroll: true });
  await expect.poll(() => link(198)).not.toBeNull();
  expect(untouched).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(link(199));
  const previous = link(198)!;
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(document.activeElement).toBe(previous);
  expect(link(0)).not.toBeNull();

  setResult(
    sessionsResult([
      ...rows.slice(0, 65),
      { ...rows[198]!, displayName: "Renamed board" },
      rows[199]!,
    ]),
  );
  await expect.poll(() => previous.getAttribute("aria-label")).toBe("Renamed board");
  expect(link(198)).toBe(previous);
  expect(document.activeElement).toBe(previous);
  expect(previous.closest("[aria-posinset]")?.getAttribute("aria-posinset")).toBe("66");
  expect(link(199)?.closest("[aria-setsize]")?.getAttribute("aria-setsize")).toBe("67");
});

it("keeps an independent offscreen track and its tab neighbor mounted during a pending return", async () => {
  await page.viewport(1280, 850);
  const key = (index: number) => `agent:main:gallery-${index}`;
  const rows = Array.from({ length: 180 }, (_, index): GatewaySessionRow => ({
    key: key(index),
    displayName: `Board ${index}`,
    kind: "direct",
    updatedAt: 180 - index,
  }));
  const [returnEntry, setReturnEntry] = createSignal<DashboardReturnEntry>();
  const link = (index: number) =>
    container.querySelector<HTMLAnchorElement>(`[data-dashboard-session="${key(index)}"] a`);
  const verdict =
    vi.fn<(outcome: string, independentMounted: boolean, targetMounted: boolean) => void>();
  const { container, unmount } = mountSolid(() => (
    <div class="content" style={{ height: "500px", overflow: "auto" }}>
      <DashboardsView
        data={{
          result: sessionsResult(rows),
          error: null,
          basePath: "",
          fallbackAgentId: "main",
          agents: [],
          mainKey: "main",
          globalScope: false,
        }}
        filters={{ view: "list", group: "none", sort: "updated", ownerIds: [], query: "" }}
        returnEntry={returnEntry()}
        handlers={{
          onFilterChange: () => {},
          onReturnComplete: (entry, outcome) => {
            if (entry) {
              verdict(outcome, Boolean(link(4)?.isConnected), Boolean(link(155)?.isConnected));
            }
          },
        }}
      />
    </div>
  ));
  onTestFinished(unmount);
  const scroller = container.querySelector<HTMLElement>(".content")!;
  await expect.poll(() => scroller.scrollHeight).toBeGreaterThan(9_000);
  await expect.poll(() => link(4)).not.toBeNull();
  const independent = link(4)!;
  independent.focus({ preventScroll: true });
  const measure = () => {
    const viewport = scroller.getBoundingClientRect();
    return {
      connected: independent.isConnected,
      active: document.activeElement === independent,
      sameScroller: independent.closest(".content") === scroller,
      above: independent.getBoundingClientRect().bottom <= viewport.top,
    };
  };
  scroller.scrollTop = 4_500;
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(4_000);
  await expect
    .poll(measure)
    .toEqual({ connected: true, active: true, sameScroller: true, above: true });
  await expect.poll(() => link(15)).toBeNull();
  await expect
    .poll(() =>
      [...container.querySelectorAll("[aria-posinset]")].some((item) => {
        const position = Number(item.getAttribute("aria-posinset"));
        const viewport = scroller.getBoundingClientRect();
        const rect = item.getBoundingClientRect();
        return (
          position > 20 &&
          position < 140 &&
          rect.bottom > viewport.top &&
          rect.top < viewport.bottom
        );
      }),
    )
    .toBe(true);
  expect(link(155)).toBeNull();
  const away = scroller.scrollTop;
  setReturnEntry({ key: key(155), top: 60, focus: true });
  await expect.poll(() => verdict.mock.calls[0]).toEqual(["blocked", true, true]);
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  expect(link(155)?.isConnected).toBe(true);
  expect(link(5)?.isConnected).toBe(true);
  expect({ ...measure(), scroll: scroller.scrollTop }).toEqual({
    connected: true,
    active: true,
    sameScroller: true,
    above: true,
    scroll: away,
  });
  setReturnEntry(undefined);
  await expect.poll(() => link(155)).toBeNull();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(link(5));
  link(5)!.blur();
  expect(document.activeElement).toBe(document.body);
  setReturnEntry({ key: key(155), top: 60, focus: true });
  await expect.poll(() => verdict.mock.calls.at(-1)?.[0]).toBe("restored");
  expect(document.activeElement).toBe(link(155));
});

it("keeps ownership through modeled tab deactivation but yields to a real focus change", async () => {
  await page.viewport(1280, 850);
  const first = "agent:main:first-dashboard";
  const second = "agent:main:second-dashboard";
  const rows: GatewaySessionRow[] = [
    { key: first, displayName: "First dashboard", kind: "direct", updatedAt: 2 },
    { key: second, displayName: "Second dashboard", kind: "direct", updatedAt: 1 },
  ];
  const [request, setRequest] = createSignal<DashboardReturnRequest>();
  const [result, setResult] = createSignal(sessionsResult(rows));
  const complete = vi.fn();
  const { container, unmount } = mountSolid(() => (
    <div class="content" style={{ height: "500px", overflow: "auto" }}>
      <DashboardsView
        data={{
          result: result(),
          error: null,
          basePath: "",
          fallbackAgentId: "main",
          agents: [],
          mainKey: "main",
          globalScope: false,
        }}
        filters={{ view: "list", group: "none", sort: "updated", ownerIds: [], query: "" }}
        returnEntry={request()}
        handlers={{
          onFilterChange: () => {},
          onReturnComplete: (entry, outcome) => {
            complete(entry, outcome);
            setRequest(undefined);
          },
        }}
      />
    </div>
  ));
  onTestFinished(unmount);
  const firstLink = container.querySelector<HTMLAnchorElement>(
    `[data-dashboard-session="${first}"] a`,
  )!;
  const other = container.querySelector<HTMLAnchorElement>(
    `[data-dashboard-session="${second}"] a`,
  )!;
  const top =
    firstLink.getBoundingClientRect().top -
    firstLink.closest(".content")!.getBoundingClientRect().top;
  const restoreFirst = async () => {
    setRequest({ key: first, top, focus: true });
    await expect.poll(() => document.activeElement).toBe(firstLink);
    await expect.poll(request).toBeUndefined();
  };
  await restoreFirst();
  const pageFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  try {
    firstLink.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    expect(firstLink.isConnected).toBe(true);
    expect(document.activeElement).toBe(firstLink);
  } finally {
    pageFocus.mockRestore();
  }
  firstLink.dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: null }));
  setRequest(null);
  await expect.poll(request).toBeUndefined();
  expect(document.activeElement).toBe(document.body);
  expect(complete).toHaveBeenLastCalledWith(null, "restored");

  await restoreFirst();
  other.focus();
  setRequest(null);
  await expect.poll(request).toBeUndefined();
  expect(document.activeElement).toBe(other);

  other.blur();
  await restoreFirst();
  firstLink.blur();
  firstLink.focus();
  setRequest(null);
  await expect.poll(request).toBeUndefined();
  expect(document.activeElement).toBe(firstLink);

  firstLink.blur();
  await restoreFirst();
  setResult(sessionsResult(rows.slice(1)));
  await expect.poll(() => firstLink.isConnected).toBe(false);
  other.focus();
  setRequest(null);
  await expect.poll(request).toBeUndefined();
  expect(document.activeElement).toBe(other);
});

it("keeps the dashboard filters and a nonempty search in reach at phone zoom", async () => {
  await page.viewport(160, 320);
  const { container, unmount } = mountSolid(() => (
    <main class="content content--hub-header">
      <DashboardsView
        data={{
          result: sessionsResult([{ key: "agent:main:gallery", kind: "direct", updatedAt: 1 }]),
          error: null,
          basePath: "",
          fallbackAgentId: "main",
          agents: [],
          mainKey: "main",
          globalScope: false,
        }}
        filters={{ view: "list", group: "author", sort: "updated", ownerIds: [], query: "N" }}
        handlers={{ onFilterChange: () => {} }}
      />
    </main>
  ));
  onTestFinished(unmount);
  const tools = container.querySelector<HTMLElement>(".dashboards-tools")!;
  for (const label of ["Filter by author", "Display"]) {
    const button = tools.querySelector(`button[aria-label="${label}"]`)!;
    const { left, right } = button.getBoundingClientRect();
    expect(left).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(window.innerWidth);
  }
  expect(tools.querySelector("input")!.clientWidth).toBeGreaterThan(0);
});
