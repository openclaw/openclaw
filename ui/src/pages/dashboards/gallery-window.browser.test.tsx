import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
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
        readReady={() => undefined}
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

  // While the old measured range is still at the far end, accept a shorter roster.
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
