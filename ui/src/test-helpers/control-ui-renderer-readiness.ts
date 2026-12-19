import type { Page } from "playwright";

/**
 * Renderer-only readiness budget for Control UI data pages.
 *
 * ui/AGENTS.md (Layout Stability) requires: "Models and Usage must also finish in < 200 ms."
 * scripts/README.md fixes the end of that interval: "Route-ready time ends after the loaded page
 * is visible for two animation frames". This probe measures that interval on the renderer clock
 * only, starting after every wire and resource dependency the page waits on has already landed,
 * so handshakes, bundle fetches and route-chunk fetches stay outside the number.
 */
export const CONTROL_UI_RENDERER_READY_BUDGET_MS = 200;

export type ControlUiRendererReadinessScope = {
  /** Custom element that owns the loading boundary under measurement. */
  readonly scope: string;
  /** Text that proves the settled state rendered inside the scope. */
  readonly settledText: string;
  /** Selector that must be absent inside the scope before the state counts as settled. */
  readonly loadingSelector: string;
};

export type ControlUiRendererReadinessReading = {
  readonly mountAtMs: number | null;
  readonly connectedAtMs: number | null;
  readonly clickAtMs: number | null;
  readonly noticeAtMs: number | null;
  readonly settledAtMs: number | null;
  readonly framesAfterNotice: number;
  readonly longTasks: ReadonlyArray<{ readonly startMs: number; readonly durationMs: number }>;
};

export type ControlUiRendererReadinessSample = {
  readonly phase: "load" | "navigation";
  /**
   * Renderer clock start of the measured window: the later of scope mount and gateway connection
   * for a load (both dependencies already in hand), the click dispatch for a navigation.
   */
  readonly startAtMs: number | null;
  readonly noticeAtMs: number | null;
  readonly settledAtMs: number | null;
  /** `settledAtMs - startAtMs`, or null when either boundary was never observed. */
  readonly readyMs: number | null;
  readonly longTaskTotalMs: number;
  readonly longestTaskMs: number;
  readonly framesAfterNotice: number;
};

type RendererReadinessProbe = {
  armNavigation(): void;
  read(): ControlUiRendererReadinessReading;
};

/**
 * Installs the in-page probe. Runs at document start on every navigation, so a fresh document
 * load records its own boundaries without the driver having to win a race against first paint.
 */
export async function installControlUiRendererReadinessProbe(
  page: Page,
  scope: ControlUiRendererReadinessScope,
): Promise<void> {
  await page.addInitScript(installRendererReadinessProbe, scope);
}

/**
 * Opens a navigation window: the next click becomes the window start and the next settle inside
 * the scope becomes its end. Call it after the page under measurement has left the DOM, so a
 * stale settled state from the previous window cannot be mistaken for the new one.
 */
export async function armControlUiRendererReadinessNavigation(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probe = Reflect.get(window, "__OPENCLAW_CONTROL_UI_RENDERER_READINESS__") as
      | RendererReadinessProbe
      | undefined;
    if (!probe) {
      throw new Error("Control UI renderer readiness probe is unavailable");
    }
    probe.armNavigation();
  });
}

/**
 * Reads the window identified by `phase` and derives its renderer-only readiness sample. Waits for
 * the page-side window to close: the settled boundary is the notice visible for two animation
 * frames, which lands after the driver's "notice is visible" check resolves.
 */
export async function readControlUiRendererReadiness(
  page: Page,
  phase: "load" | "navigation",
): Promise<ControlUiRendererReadinessSample> {
  await page.waitForFunction(
    () => {
      const probe = Reflect.get(window, "__OPENCLAW_CONTROL_UI_RENDERER_READINESS__") as
        | RendererReadinessProbe
        | undefined;
      return probe?.read().settledAtMs !== null;
    },
    undefined,
    { timeout: 30_000 },
  );
  const reading = await page.evaluate(() => {
    const probe = Reflect.get(window, "__OPENCLAW_CONTROL_UI_RENDERER_READINESS__") as
      | RendererReadinessProbe
      | undefined;
    if (!probe) {
      throw new Error("Control UI renderer readiness probe is unavailable");
    }
    return probe.read();
  });
  const startAtMs =
    phase === "navigation"
      ? reading.clickAtMs
      : reading.mountAtMs !== null && reading.connectedAtMs !== null
        ? Math.max(reading.mountAtMs, reading.connectedAtMs)
        : null;
  const { noticeAtMs, settledAtMs } = reading;
  const readyMs =
    startAtMs === null || settledAtMs === null ? null : Math.max(0, settledAtMs - startAtMs);
  const windowTasks =
    startAtMs === null || settledAtMs === null
      ? []
      : reading.longTasks.filter(
          (task) => task.startMs >= startAtMs && task.startMs <= settledAtMs,
        );
  return {
    phase,
    startAtMs,
    noticeAtMs,
    settledAtMs,
    readyMs,
    longTaskTotalMs: windowTasks.reduce((total, task) => total + task.durationMs, 0),
    longestTaskMs: windowTasks.reduce((longest, task) => Math.max(longest, task.durationMs), 0),
    framesAfterNotice: reading.framesAfterNotice,
  };
}

function installRendererReadinessProbe(scope: ControlUiRendererReadinessScope): void {
  const state = {
    mountAtMs: null as number | null,
    connectedAtMs: null as number | null,
    clickAtMs: null as number | null,
    noticeAtMs: null as number | null,
    settledAtMs: null as number | null,
    framesAfterNotice: 0,
    navigationArmed: false,
  };
  const longTasks: Array<{ startMs: number; durationMs: number }> = [];
  const settledNow = (): boolean => {
    const root = document.querySelector(scope.scope);
    if (!root) {
      return false;
    }
    if (root.querySelector(scope.loadingSelector)) {
      return false;
    }
    return Boolean(root.querySelector('[role="alert"]')?.textContent?.includes(scope.settledText));
  };
  // Settle end condition: the settled state present, then visible for two animation frames.
  const watchSettle = (): void => {
    if (state.noticeAtMs !== null) {
      return;
    }
    if (state.navigationArmed && state.clickAtMs === null) {
      return;
    }
    if (!settledNow()) {
      return;
    }
    state.noticeAtMs = performance.now();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        state.settledAtMs = performance.now();
        state.framesAfterNotice = 2;
      });
    });
  };
  const mutations = new MutationObserver(watchSettle);
  mutations.observe(document, { characterData: true, childList: true, subtree: true });
  watchSettle();
  // Dependency boundaries are polled at frame rate and each recorded once, at the first frame
  // that observes it: the page element mounting and the connection reporting its scopes are the
  // two inputs the settled state derives from.
  const pollDependencies = (): void => {
    const now = performance.now();
    if (state.mountAtMs === null && document.querySelector(scope.scope)) {
      state.mountAtMs = now;
    }
    if (
      state.connectedAtMs === null &&
      window.openclawControlUi?.snapshot().gatewayPhase === "connected"
    ) {
      state.connectedAtMs = now;
    }
    if (state.mountAtMs === null || state.connectedAtMs === null) {
      requestAnimationFrame(pollDependencies);
    }
  };
  requestAnimationFrame(pollDependencies);
  document.addEventListener(
    "click",
    () => {
      if (!state.navigationArmed || state.clickAtMs !== null) {
        return;
      }
      state.clickAtMs = performance.now();
    },
    { capture: true },
  );
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({ startMs: entry.startTime, durationMs: entry.duration });
        if (longTasks.length > 512) {
          longTasks.shift();
        }
      }
    });
    observer.observe({ type: "longtask", buffered: true });
  } catch {
    // longtask support is optional: the readiness interval is still measured without it.
  }
  const probe: RendererReadinessProbe = {
    armNavigation() {
      state.navigationArmed = true;
      state.clickAtMs = null;
      state.noticeAtMs = null;
      state.settledAtMs = null;
      state.framesAfterNotice = 0;
    },
    read() {
      return {
        mountAtMs: state.mountAtMs,
        connectedAtMs: state.connectedAtMs,
        clickAtMs: state.clickAtMs,
        noticeAtMs: state.noticeAtMs,
        settledAtMs: state.settledAtMs,
        framesAfterNotice: state.framesAfterNotice,
        longTasks: longTasks.map((task) => ({
          startMs: task.startMs,
          durationMs: task.durationMs,
        })),
      };
    },
  };
  // Inlined global name: this function is serialized into the page, so it cannot close over
  // module scope.
  Reflect.set(window, "__OPENCLAW_CONTROL_UI_RENDERER_READINESS__", probe);
}
