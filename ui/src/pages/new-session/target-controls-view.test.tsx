/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { CatalogBar } from "./catalog-target-view.tsx";
import { createDraftFixture } from "./draft-submission-flow.test-support.ts";
import { createNewSessionRouteData } from "./location.test-support.ts";
import type { NewSessionRouteData } from "./location.ts";
import { NewSessionPlaceControls } from "./target-controls-view.tsx";

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

it("retains catalog retry readiness through coalesced requests and host completion", async () => {
  const first = createDeferred();
  const second = createDeferred();
  const rendered = createDeferred();
  const data: NewSessionRouteData = { ...createNewSessionRouteData(), catalogId: "terminal" };
  const [revision, setRevision] = createSignal(0);
  const updateComplete = vi.fn(() => rendered.promise);
  const f = createDraftFixture({
    data,
    onChange: () => setRevision((value) => value + 1),
    updateComplete,
  });
  onTestFinished(() => f.gateway.disconnect());
  const revalidate = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  Object.assign(f.context, { revalidate });
  const gateway = () => {
    revision();
    return f.gateway;
  };
  const { container } = mountSolid(() => (
    <CatalogBar
      data={data}
      groupPending
      retrying={gateway().catalogRetrying}
      retryRead={gateway().catalogRetryRead}
      onRetry={() => f.gateway.handleCatalogRetry()}
      agentSelect={undefined}
      placeSelect={undefined}
    />
  ));
  const button = container.querySelector("button")!;
  button.click();
  await waitForSolid(() => expect(button.disabled).toBe(true));
  expect(button.textContent).toContain("Loading");
  f.gateway.handleCatalogRetry();
  expect(revalidate).toHaveBeenCalledTimes(1);

  first.resolve();
  await waitForFast(() => expect(updateComplete).toHaveBeenCalledOnce());
  expect(button.disabled).toBe(true);
  expect(revalidate).toHaveBeenCalledTimes(1);
  rendered.resolve();
  await waitForFast(() => expect(revalidate).toHaveBeenCalledTimes(2));
  expect(container.querySelector("button")).toBe(button);
  expect(button.disabled).toBe(true);

  data.startTerminal = true;
  data.catalogLabel = "Terminal";
  second.resolve();
  await waitForFast(() => expect(button.disabled).toBe(false));
  expect(container.querySelector("button")).toBe(button);
  expect(button.textContent).toContain("Retry");
});

it("retries a rejected catalog read through the current owner", async () => {
  const failed = createDeferred();
  const recovered = createDeferred();
  const [read, setRead] = createSignal<{ promise?: Promise<void> }>({});
  const retry = vi.fn(() => setRead({ promise: recovered.promise }));
  const [onRetry, setOnRetry] = createSignal(() => retry);
  const { container } = mountSolid(() => (
    <CatalogBar
      groupPending
      retrying={false}
      retryRead={read().promise}
      onRetry={onRetry()}
      agentSelect={undefined}
      placeSelect={undefined}
    />
  ));
  setRead({ promise: failed.promise });
  await waitForSolid(() =>
    expect(container.querySelector("button")!.disabled, "initial read pending").toBe(true),
  );
  failed.reject(new Error("catalog unavailable"));
  await waitForFast(() => expect(container.querySelector("button")!.disabled).toBe(false));
  container.querySelector("button")!.click();
  await waitForSolid(() =>
    expect(container.querySelector("button")!.disabled, "retry read pending").toBe(true),
  );
  expect(retry).toHaveBeenCalledOnce();
  recovered.resolve();
  await waitForFast(() => expect(container.querySelector("button")!.disabled).toBe(false));
  const button = container.querySelector("button")!;
  const replacement = vi.fn();
  setOnRetry(() => replacement);
  flush();
  expect(container.querySelector("button")).toBe(button);
  button.click();
  expect(retry).toHaveBeenCalledOnce();
  expect(replacement).toHaveBeenCalledOnce();
});

function placeControlsParams(f: ReturnType<typeof createDraftFixture>) {
  return {
    context: f.context,
    data: undefined,
    gateway: f.gateway,
    place: f.place,
    submitting: false,
    pendingPlacement: false,
    onConnectMachine: vi.fn(),
    onNavigate: vi.fn(),
    onFocusComposer: vi.fn(),
    onChange: vi.fn(),
  };
}

it.each([8, 200])(
  "filters %i projects once per query, with or without a selection",
  async (size) => {
    const [revision, change] = createSignal(0);
    let idReads = 0;
    let matchReads = 0;
    // Count the nonmatching rows: reads on the visible result also serve rendering and selection.
    let projects = Array.from({ length: size }, (_, index) => ({
      get id() {
        if (index < size - 1) {
          idReads++;
        }
        return "project-" + index;
      },
      get displayName() {
        if (index < size - 1) {
          matchReads++;
        }
        return index === size - 1 ? "Needle" : "Project " + index;
      },
      source: "registered" as const,
      repoRoot: "/fixture/" + index,
    }));
    const f = createDraftFixture({
      methods: [
        "projects.list",
        "projects.searchRemote",
        "projects.checkoutOptions",
        "worktrees.branches",
        "sessions.create",
      ],
      onChange: () => change((value) => value + 1),
      request: async (method) => {
        if (method === "projects.list") {
          return {
            projects,
            recents: [
              { kind: "project", projectId: "project-" + (size - 1), displayName: "Needle" },
            ],
          };
        }
        if (method === "projects.searchRemote") {
          return { projects: [], credential: "configured" };
        }
        if (method === "worktrees.branches") {
          return {
            branches: [{ name: "main", kind: "local" }],
            headBranch: "main",
            repositoryStatus: "git",
          };
        }
        return { current: true, worktree: true };
      },
    });
    const browser = f.place.browser;
    await browser.refreshProjects();
    browser.changeProjectQuery("x");
    browser.popoverCallbacks("project").onPopoverShow();
    const params = placeControlsParams(f);
    const { container, unmount } = mountSolid(() => (
      <NewSessionPlaceControls params={(revision(), { ...params })} />
    ));
    onTestFinished(() => {
      unmount();
      f.place.modelControl.invalidate(true);
      browser.disconnect();
      f.gateway.disconnect();
    });
    const trigger = container.querySelector<HTMLButtonElement>("#new-session-project-trigger")!;
    for (const alreadySelected of [false, true]) {
      await waitForSolid(() =>
        expect(container.querySelector('input[type="search"]')).not.toBeNull(),
      );
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      input.focus();
      idReads = matchReads = 0;
      f.request.mockClear();
      input.value = "needle";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() =>
        expect(container.textContent).toContain("No additional GitHub repositories"),
      );
      expect(document.activeElement).toBe(input);
      expect(f.request.mock.calls.map(([method, args]) => [method, args])).toEqual([
        ["projects.searchRemote", { query: "needle" }],
      ]);
      expect.soft([idReads, matchReads]).toEqual([0, size - 1]);
      if (!alreadySelected) {
        const id = "project-" + (size - 1);
        container.querySelector<HTMLButtonElement>(`[data-value="project:${id}"]`)!.click();
        await waitForSolid(() => expect(trigger.textContent).toContain("Needle"));
        expect(
          f.request.mock.calls
            .filter(([m]) => m === "projects.checkoutOptions")
            .map(([, args]) => args),
        ).toEqual([{ projectId: id, agentId: "main" }]);
        await waitForSolid(() => expect(f.place.repository.kind).toBe("git"));
        browser.changeProjectQuery("x");
        trigger.click();
      }
    }
    projects = [{ ...projects.at(-1)!, displayName: "Updated name" }];
    const replacement = createDeferred<{ projects: typeof projects }>();
    f.request.mockReturnValueOnce(replacement.promise);
    const refreshing = browser.refreshProjects(true);
    await waitForSolid(() => expect(trigger.textContent).not.toContain("Needle"));
    expect(browser.selectedProject()).toBeUndefined();
    replacement.resolve({ projects });
    await refreshing;
    await waitForSolid(() => expect(trigger.textContent).toContain("Updated name"));
    projects = [];
    await browser.refreshProjects();
    await waitForSolid(() => expect(trigger.hasAttribute("data-project-id")).toBe(false));
  },
);

it.each([
  { name: "writer click", writable: true, advertised: true, enter: false },
  { name: "writer Enter", writable: true, advertised: true, enter: true },
  { name: "IME Enter", writable: true, advertised: true, enter: true, composing: "flag" },
  { name: "WebKit IME Enter", writable: true, advertised: true, enter: true, composing: "end" },
  { name: "guest Enter", writable: false, advertised: true, enter: true },
  { name: "unadvertised create", writable: true, advertised: false, enter: true },
])(
  "gates pasted Git URL selection for $name",
  async ({ writable, advertised, enter, composing }) => {
    const cloneUrl = "https://github.com/openclaw/openclaw.git";
    const f = createDraftFixture({
      scopes: [
        "operator.sessions.read",
        "operator.sessions.write",
        ...(writable ? ["operator.write"] : []),
      ],
      methods: ["projects.add", ...(advertised ? ["sessions.create"] : [])],
    });
    f.place.browser.popoverCallbacks("project").onPopoverShow();
    f.place.browser.changeProjectQuery(cloneUrl);
    const { container } = mountSolid(() => (
      <NewSessionPlaceControls params={placeControlsParams(f)} />
    ));
    await waitForSolid(() =>
      expect(container.querySelector(".header-search__input")).not.toBeNull(),
    );
    const available = writable && advertised;
    const clone = container.querySelector<HTMLButtonElement>('[data-value="project-clone-url"]');
    expect(clone !== null).toBe(available);
    if (enter) {
      const input = container.querySelector<HTMLInputElement>(".header-search__input")!;
      if (composing === "end") {
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      }
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: composing === "flag",
          bubbles: true,
          cancelable: true,
        }),
      );
    } else {
      expect(clone?.disabled).toBe(false);
      clone!.click();
    }
    expect(f.place.browser.remoteProject).toEqual(
      available && !composing ? { identity: cloneUrl, cloneUrl } : null,
    );
    expect(f.request).not.toHaveBeenCalledWith("projects.add", expect.anything());
  },
);
