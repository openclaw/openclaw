import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { buildMultiResult, buildProps } from "./view.test-support.tsx";
import { SessionsView } from "./view.tsx";
import "../../styles.css";
import "../../styles/settings.css";

afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
});

it.each([1280, 390])(
  "shows title and detail placeholders while loading at %i px",
  async (width) => {
    await page.viewport(width, 900);
    const view = mountSolid(() => (
      <openclaw-sessions-page>
        <SessionsView
          {...buildProps(buildMultiResult([]))}
          result={null}
          loading
          roster={createDeferred<null>().promise}
        />
      </openclaw-sessions-page>
    ));
    const bars = () => [
      ...view.container.querySelectorAll<HTMLElement>(
        ".session-skeleton--title, .session-skeleton--facts",
      ),
    ];
    await expect.poll(() => bars().length).toBe(8);
    for (const bar of bars()) {
      expect(bar.getBoundingClientRect().width).toBeGreaterThan(40);
    }
  },
);

it.each([1280, 390])(
  "keeps each row and its focused link through live row updates at %i px",
  async (width) => {
    await page.viewport(width, 900);
    const result = buildMultiResult(
      Array.from({ length: 40 }, (_, index) => ({
        key: "agent:main:row-" + index,
        label: "Row " + index,
        kind: "direct" as const,
        updatedAt: 100 - index,
      })),
    );
    const [current, setCurrent] = createSignal(buildProps(result));
    const view = mountSolid(() => (
      <openclaw-sessions-page>
        <SessionsView {...current()} />
      </openclaw-sessions-page>
    ));
    const rows = () => [...view.container.querySelectorAll<HTMLElement>(".session-row")];
    await expect.poll(() => rows().length).toBe(40);
    const link = rows()[3]!.querySelector<HTMLAnchorElement>(".session-row__main")!;
    link.focus();
    const before = rows();
    const sessions = [...result.sessions];
    sessions[3] = { ...sessions[3]!, unread: true, status: "running", hasActiveRun: true };
    setCurrent((previous) => ({ ...previous, result: { ...result, sessions } }));
    flush();
    expect(rows()).toEqual(before);
    expect(document.activeElement).toBe(link);
    expect(rows()[3]!.querySelector(".session-row__spinner")).not.toBeNull();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement?.closest(".session-row")).toBe(rows()[3]);
  },
);
