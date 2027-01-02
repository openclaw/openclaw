import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { buildSkillLibraryMock } from "../../test-helpers/skill-library-fixtures.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { pages } from "./route.ts";
import { mountSkills, personalLibrary } from "./skills-page.test-support.tsx";
import { libraryEntry } from "./skills.test-support.ts";
import { cleanupSkillsViews, renderSkills } from "./view.solid.test-support.tsx";
import { createProps, createReport, createSkill } from "./view.test-support.ts";
afterEach(cleanupSkillsViews);

function renderDiscovery(
  {
    skill,
    ...props
  }: Parameters<typeof createProps>[0] & {
    skill?: Parameters<typeof createSkill>[0];
  },
  container = document.createElement("div"),
) {
  renderSkills(
    createProps({ surface: "discovery", report: createReport([createSkill(skill)]), ...props }),
    container,
  );
  return container;
}

function showInstalled(container: HTMLElement) {
  [...container.querySelectorAll<HTMLButtonElement>(".plugin-catalog-chip")]
    .find((chip) => chip.textContent === "Installed")!
    .click();
  flush();
}

const shelfText = (container: HTMLElement) =>
  container.querySelector(".skill-installed-shelf")?.textContent ?? "";

const remoteSkill = (owner = "alice", slug = "repo", displayName = "Repo") => ({
  score: 1,
  registry: "https://clawhub.ai",
  slug,
  installRef: `@${owner}/${slug}`,
  displayName,
});

describe("unified skill discovery", () => {
  it("keeps an install failure separate from the inventory retry", () => {
    const props = createProps({ surface: "discovery", error: "Install failed" });
    props.state.skillsAgentId = "main";
    const container = document.createElement("div");
    renderSkills(props, container);
    expect(container.querySelector('[role="alert"]')?.textContent?.trim()).toBe("Install failed");
  });

  it("keeps discovery results when opening a skill, but adopts a changed search result", async () => {
    const summary = vi.fn(() => "Original summary");
    const row = remoteSkill();
    const search = vi
      .fn()
      .mockResolvedValueOnce({
        results: [
          {
            ...row,
            get summary() {
              return summary();
            },
          },
        ],
      })
      .mockResolvedValueOnce({ results: [{ ...row, summary: "Revised summary" }] });
    const detail = vi.fn(() => ({
      skill: { ...row, displayName: "Selected skill", createdAt: 1, updatedAt: 2 },
    }));
    const sources: Record<string, () => unknown> = {
      "skills.search": search,
      "skills.detail": detail,
      "skills.library.list": () => personalLibrary,
    };
    const { page } = mountSkills(async (method) => sources[method]?.() ?? {});
    const card = () => page.querySelector('[data-skill-id="remote:@alice/repo"]');
    await waitForFast(() => expect(card()?.textContent).toContain("Original summary"));
    const first = card()!;
    summary.mockClear();
    first.querySelector<HTMLButtonElement>(".skill-discovery-card__open")!.click();
    await waitForFast(() =>
      expect(page.querySelector(".skill-page h1")?.textContent).toBe("Selected skill"),
    );
    page.querySelector<HTMLAnchorElement>(".plugins-settings-breadcrumb__parent")!.click();
    await waitForFast(() => expect(page.querySelector(".skill-page")).toBeNull());
    expect(card()).toBe(first);
    expect(summary).not.toHaveBeenCalled();
    expect(detail).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();

    const input = page.querySelector<HTMLInputElement>('input[name="skills-search"]')!;
    input.value = "re";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    await Promise.resolve();
    expect(search).toHaveBeenCalledOnce();
    input.value = "repo";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const submit = () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    submit();
    submit();
    await Promise.resolve();
    expect(search).toHaveBeenCalledTimes(2);
    await waitForFast(() => expect(card()?.textContent).toContain("Revised summary"));
    submit();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("returns to the open overview while refreshing it and never replays it across a reconnect", async () => {
    const initial = remoteSkill("alice", "first", "First");
    const updated = remoteSkill("alice", "new", "New");
    const refresh = Promise.withResolvers<{ results: (typeof initial)[] }>();
    const feed = vi
      .fn()
      .mockResolvedValueOnce({ results: [initial] })
      .mockResolvedValueOnce({ results: [remoteSkill()] })
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce({ results: [remoteSkill()] })
      .mockImplementation(() => new Promise(() => {}));
    const { page, connection, context } = mountSkills(async (method) =>
      method === "skills.search"
        ? feed()
        : method === "skills.library.list"
          ? personalLibrary
          : createReport([]),
    );
    const row = (slug: string) =>
      page.querySelector('[data-skill-id="remote:@alice/' + slug + '"]');
    const input = page.querySelector<HTMLInputElement>('input[name="skills-search"]')!;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      flush();
    };
    await waitForFast(() => expect(row("first")).not.toBeNull());
    type("repo");
    await waitForFast(() => expect(row("repo")).not.toBeNull());
    type("");
    await waitForFast(() => expect(row("first")).not.toBeNull());
    expect(feed).toHaveBeenCalledTimes(3);
    expect(row("repo")).toBeNull();
    refresh.resolve({ results: [updated] });
    await waitForFast(() => expect(row("new")).not.toBeNull());
    expect(row("first")).toBeNull();
    type("repo");
    await waitForFast(() => expect(row("repo")).not.toBeNull());
    const connected = context.gateway.snapshot;
    connection.publish({ ...connected, phase: "reconnecting" });
    connection.publish(connected);
    await waitForFast(() => expect(feed).toHaveBeenCalledTimes(5));
    type("");
    await waitForFast(() => expect(feed).toHaveBeenCalledTimes(6));
    expect(row("new")).toBeNull();
  });

  it("retires restored cards on refresh failure and retries without the old cursor", async () => {
    const failed = Promise.withResolvers<never>();
    const overview = vi
      .fn()
      .mockResolvedValueOnce({ results: [remoteSkill()], nextCursor: "old" })
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce({ results: [remoteSkill("alice", "fresh", "Fresh")] });
    const feed = vi.fn((params: unknown) => {
      if (
        params &&
        typeof params === "object" &&
        ("cursor" in params || ("query" in params && params.query))
      ) {
        return { results: [] };
      }
      return overview();
    });
    const { page } = mountSkills(async (method, params) =>
      method === "skills.search"
        ? feed(params)
        : method === "skills.library.list"
          ? personalLibrary
          : createReport([]),
    );
    const card = () => page.querySelector('[data-skill-id="remote:@alice/repo"]');
    const input = page.querySelector<HTMLInputElement>('input[name="skills-search"]')!;
    await waitForFast(() => expect(card()).not.toBeNull());
    input.value = "other";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitForFast(() =>
      expect(page.querySelector(".settings-empty"), "empty query result").not.toBeNull(),
    );
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForFast(() => expect(card()).not.toBeNull());
    failed.reject(new Error("Feed unavailable"));
    const alert = () => page.querySelector('[role="alert"]');
    await waitForFast(() => expect(alert()?.textContent).toContain("Feed unavailable"));
    expect(card()).toBeNull();
    alert()!.querySelector("button")!.click();
    await waitForFast(() =>
      expect(page.querySelector('[data-skill-id="remote:@alice/fresh"]')).not.toBeNull(),
    );
    expect(overview).toHaveBeenCalledTimes(3);
    expect(feed.mock.lastCall?.[0]).toEqual({ limit: 20 });
  });

  describe.each(["", "calendar"])("discovery (query=%s)", (clawhubQuery) => {
    it.each([
      { source: "pending library", error: null },
      { source: "failed first report", error: "Installed skill inventory unavailable" },
    ])("waits for known inventory with a $source", ({ error }) => {
      const props = { clawhubQuery, clawhubResults: [], report: createReport([]), error };
      const unknown = error ? { ...props, report: null } : { ...props, libraryEntries: undefined };
      const container = renderDiscovery(unknown);
      const alert = () => container.querySelector('[role="alert"]')?.textContent ?? null;
      expect(alert()).toBe(error);
      expect(container.querySelector(".settings-empty")).toBeNull();
      expect(container.querySelector<HTMLInputElement>('input[type="search"]')?.disabled).toBe(
        false,
      );

      renderDiscovery({ ...unknown, clawhubResults: [remoteSkill()] }, container);
      expect(container.querySelector('[data-skill-id="remote:@alice/repo"]')).not.toBeNull();
      expect(container.querySelector(".settings-empty")).toBeNull();

      renderDiscovery(
        error ? props : { ...props, libraryEntries: [], readCategories: () => null },
        container,
      );
      expect(alert()).toBe(error);
      expect(container.querySelector(".settings-empty")?.textContent).toBe(
        clawhubQuery ? "No skills match your search." : "No skills yet. Search ClawHub to add one.",
      );
    });
  });

  it("shows first content before installed status and adopts the route result once", async () => {
    const entry = libraryEntry();
    const report = createReport([
      createSkill({ skillKey: "prefetched-status", name: "Prefetched status" }),
    ]);
    const status = Promise.withResolvers<typeof report>();
    const request = vi.fn(async (method: string) => {
      if (method === "skills.status") {
        return status.promise;
      }
      if (method === "skills.library.list") {
        return { ...personalLibrary, entries: [entry] };
      }
      if (method === "skills.search") {
        return { results: [] };
      }
      throw new Error("Unexpected method: " + method);
    });
    const mounted = mountSkills(request, "discovery", { pendingRoute: true });
    const loader = pages[0].loader!;
    const route = Promise.resolve(
      loader(
        mounted.context,
        createRouteLoaderOptions({ pathname: "/skills", search: "", hash: "" }),
      ),
    ).then((result) => {
      if ("type" in result) {
        throw new Error("Expected Skills route data, received " + result.type);
      }
      mounted.publishRouteData(result);
    });
    try {
      await waitForFast(() => expect(shelfText(mounted.container)).toContain(entry.slug));
      expect(shelfText(mounted.container)).not.toContain("Prefetched status");
    } finally {
      status.resolve(report);
      await route;
    }
    await waitForFast(() => expect(shelfText(mounted.container)).toContain("Prefetched status"));
    showInstalled(mounted.container);
    expect(
      mounted.container.querySelector('[data-skill-id="library:' + entry.skillId + '"]'),
    ).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-skill-id="local:prefetched-status"]'),
    ).not.toBeNull();
    expect(request.mock.calls.filter(([method]) => method === "skills.status")).toHaveLength(1);
  });

  it("keeps the feed usable without category support, and retries a failed taxonomy independently", async () => {
    const research = { slug: "research", label: "Research" };
    const categories = vi
      .fn()
      .mockRejectedValueOnce(new Error("Directory unavailable"))
      .mockResolvedValue({ categories: [research] });
    const feed = vi.fn(() => ({ results: [{ ...remoteSkill(), categories: [research.slug] }] }));
    const sources: Record<string, () => unknown> = {
      "skills.categories": categories,
      "skills.search": feed,
      "skills.library.list": () => personalLibrary,
    };
    const { container, context, connection } = mountSkills(
      async (method) => sources[method]?.() ?? {},
    );
    const section = () =>
      container
        .querySelector('[data-skill-id="remote:@alice/repo"]')
        ?.closest<HTMLElement>("[data-catalog-section]")?.dataset.catalogSection;
    await waitForFast(() => expect(section()).toBe("clawhub"));
    expect(categories).not.toHaveBeenCalled();
    connection.publish({
      ...context.gateway.snapshot,
      hello: gatewayHelloForMethods(["skills.categories"]),
    });
    const alert = () => container.querySelector('[role="alert"]');
    await waitForFast(() => expect(alert()?.textContent).toContain("Directory unavailable"));
    expect(section()).toBe("clawhub");
    const reads = feed.mock.calls.length;
    alert()!.querySelector("button")!.click();
    await waitForFast(() => expect(section()).toBe("category-research"));
    expect(feed).toHaveBeenCalledTimes(reads);
  });

  it("keeps cards visible without a loading label while loading", () => {
    const container = document.createElement("div");
    for (const loading of [true, false]) {
      renderDiscovery({ loading, clawhubQuery: "repo" }, container);
      expect(container.querySelectorAll(".plugin-catalog-card")).toHaveLength(1);
      expect(container.querySelector(".plugin-catalog-grid")?.getAttribute("aria-busy")).toBe(
        String(loading),
      );
      expect(container.textContent).not.toContain("Loading…");
    }
  });
  it("shows separate personal/team copies and merges only their persisted runtime command identity", () => {
    const libraries = buildSkillLibraryMock().map((item) => item.entry);
    const onLibraryOpen = vi.fn();
    const container = renderDiscovery({
      libraryEntries: libraries,
      onLibraryOpen,
      skill: { name: libraries[0]!.name, source: "openclaw-library" },
    });
    showInstalled(container);
    expect(container.querySelectorAll(".plugin-catalog-card")).toHaveLength(3);
    const cards = [...container.querySelectorAll(".plugin-catalog-card")];
    expect(cards[0]?.textContent).toContain("Alice");
    expect(cards[1]?.textContent).toContain("Bob");
    cards[1]?.querySelector<HTMLButtonElement>(".plugin-catalog-card__primary-link")!.click();
    expect(onLibraryOpen).toHaveBeenCalledWith(libraries[1]!.skillId);
  });

  it("reports an empty category independently of installed matches or pending inventory", () => {
    const container = renderDiscovery({
      clawhubCategory: { slug: "research", label: "Research" },
      clawhubQuery: "repo",
      clawhubResults: [],
      libraryEntries: undefined,
      loading: true,
    });
    expect(container.querySelector(".plugin-catalog-card")).toBeNull();
    expect(container.querySelector(".settings-empty")?.textContent).toBe(
      "No skills match your filters.",
    );
  });

  it("previews only advertised memberships in taxonomy order, with a flat remainder", () => {
    const alpha = { slug: "lab-a", label: "Field work" };
    const beta = { slug: "lab-b", label: "On call" };
    const tagged = Array.from({ length: 6 }, (_, index) => ({
      ...remoteSkill("alice", "row-" + index, "Row " + index),
      categories: index ? [alpha.slug] : [alpha.slug, beta.slug, beta.slug],
    }));
    const uncategorized = [
      remoteSkill("alice", "old"),
      { ...remoteSkill("alice", "unknown"), categories: ["unadvertised"] },
    ];
    const onCategoryChange = vi.fn();
    const props = { clawhubResults: [...tagged, ...uncategorized], onCategoryChange };
    const container = renderDiscovery({ ...props, readCategories: () => null });
    expect(
      container.querySelector('[role="status"][aria-busy="true"]')?.getAttribute("aria-label"),
    ).toBe("Searching…");
    expect(shelfText(container)).toBe("");
    expect(container.querySelector("[data-skill-id]")).toBeNull();
    showInstalled(container);
    expect(
      container.querySelector('[data-catalog-section="installed"] [data-skill-id]'),
    ).not.toBeNull();
    container.querySelector<HTMLButtonElement>(".plugin-catalog-chip")!.click();
    flush();
    onCategoryChange.mockClear();
    const disconnected = { ...props, connected: false, readCategories: () => null };
    renderDiscovery(disconnected, container);
    expect(container.textContent).not.toContain("Not connected to the Gateway.");
    expect(shelfText(container)).not.toBe("");
    renderDiscovery({ ...disconnected, offlineStable: true }, container);
    expect(container.querySelector(".plugin-catalog-chips + [role=status]")?.textContent).toContain(
      "Not connected to the Gateway.",
    );
    const categories = [beta, alpha, { slug: "empty", label: "Empty" }];
    renderDiscovery({ ...props, readCategories: () => ({ categories }) }, container);
    expect(shelfText(container)).not.toBe("");
    const sections = [...container.querySelectorAll("[data-catalog-section]")];
    expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
      "On call",
      "Field work",
      "ClawHub",
    ]);
    const ids = (section: Element) =>
      [...section.querySelectorAll("[data-skill-id]")].map((el) =>
        el.getAttribute("data-skill-id"),
      );
    expect(ids(sections[0]!)).toEqual(["remote:@alice/row-0"]);
    expect(ids(sections[1]!)).toEqual(tagged.slice(0, 4).map((row) => "remote:" + row.installRef));
    expect(ids(sections[2]!)).toEqual(uncategorized.map((row) => "remote:" + row.installRef));
    const chip = [...container.querySelectorAll<HTMLButtonElement>(".plugin-catalog-chip")].find(
      (button) => button.textContent === alpha.label,
    )!;
    const focus = vi.spyOn(chip, "focus");
    sections[1]!.querySelector<HTMLButtonElement>(".plugin-catalog-section__view-all")!.click();
    expect(focus).toHaveBeenCalledOnce();
    expect(onCategoryChange).toHaveBeenCalledExactlyOnceWith(alpha);
    expect(sections[2]!.querySelector(".plugin-catalog-section__view-all")).toBeNull();
  });

  it("does not mistake an invalid namesake for a ClawHub install", () => {
    const container = renderDiscovery({
      skill: {
        name: "Repo",
        clawhub: { status: "invalid", valid: false, reason: "Origin does not match" },
      },
      clawhubResults: [remoteSkill()],
    });
    expect(shelfText(container)).toContain("Repo");
    expect(container.querySelectorAll(".plugin-catalog-card")).toHaveLength(1);
    expect(container.querySelectorAll(".plugin-catalog-card__install")).toHaveLength(1);
  });
  it("combines installed and remote skills in one search with exclusive status/install actions", () => {
    const onClawHubQueryChange = vi.fn();
    const onClawHubInstall = vi.fn();
    const onDetailOpen = vi.fn();
    const container = renderDiscovery({
      clawhubQuery: "repo",
      clawhubResults: [remoteSkill("alice", "repo-helper", "Repo Helper")],
      onClawHubQueryChange,
      onClawHubInstall,
      onDetailOpen,
    });
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="search"]');
    expect(inputs).toHaveLength(1);
    expect(container.querySelectorAll(".plugin-catalog-card")).toHaveLength(2);
    expect(container.querySelectorAll("input.settings-toggle__input, .skills-group")).toHaveLength(
      0,
    );
    const local = container.querySelector('[data-skill-id="local:repo-skill"]')!;
    expect(local.querySelector('[role="img"]')?.getAttribute("title")).toContain("Ready");
    expect(local.querySelector(".plugin-catalog-card__install")).toBeNull();
    local.querySelector<HTMLButtonElement>(".plugin-catalog-card__primary-link")!.click();
    expect(onDetailOpen).toHaveBeenCalledWith("repo-skill");
    const remote = container.querySelector('[data-skill-id="remote:@alice/repo-helper"]')!;
    remote.querySelector<HTMLButtonElement>(".plugin-catalog-card__install")!.click();
    expect(onClawHubInstall).toHaveBeenCalledWith("@alice/repo-helper");
    inputs[0]!.value = "calendar";
    inputs[0]!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onClawHubQueryChange).toHaveBeenCalledWith("calendar");
  });

  it("merges a discovery page without comparing every remote row with every installation", () => {
    let originReads = 0;
    let sourceReads = 0;
    const skills = Array.from({ length: 52 }, (_, i) => ({
      ...createSkill({ name: "Installed " + i, skillKey: "installed-" + i }),
      get source() {
        sourceReads++;
        return "workspace";
      },
      get clawhub() {
        originReads++;
        return undefined;
      },
    }));
    const rows = Array.from({ length: 20 }, (_, i) => remoteSkill("alice", "remote-" + i));
    const libraries = Array.from({ length: 10 }, (_, i) =>
      libraryEntry({ skillId: "lib-" + i, name: "command-" + i }),
    );
    const container = renderDiscovery({
      report: createReport(skills),
      clawhubResults: rows,
      libraryEntries: libraries,
    });
    expect(shelfText(container)).toContain("62");
    expect(container.querySelector('[data-skill-id="remote:@alice/remote-0"]')).not.toBeNull();
    expect(originReads).toBeLessThanOrEqual(skills.length * 3);
    expect(sourceReads).toBeLessThanOrEqual(skills.length * 3);
  });

  it("deduplicates verified registry identity without hiding namesakes or another publisher", () => {
    const container = renderDiscovery({
      clawhubQuery: "repo",
      skill: {
        name: "Local name",
        clawhub: {
          status: "linked",
          valid: true,
          registry: "https://clawhub.ai",
          slug: "repo",
          ownerHandle: "alice",
          installedVersion: "1.0.0",
          installedAt: 1,
          originPath: "/tmp/origin",
          lockPath: "/tmp/lock",
        },
      },
      clawhubResults: ["alice", "bob"].map((owner) => remoteSkill(owner)),
    });
    expect(container.querySelectorAll(".plugin-catalog-card")).toHaveLength(2);
    expect(container.querySelector('[data-skill-id="local:repo-skill"]')).not.toBeNull();
    expect(container.querySelector('[data-skill-id="remote:@alice/repo"]')).toBeNull();
    expect(container.querySelector('[data-skill-id="remote:@bob/repo"]')).not.toBeNull();
  });

  it("keeps local results usable during remote failure and explains missing setup in the dot", () => {
    const container = renderDiscovery({
      clawhubQuery: "repo",
      clawhubSearchError: "Registry unavailable",
      skill: {
        eligible: false,
        missing: { bins: ["repo-cli"], anyBins: [], env: [], config: [], os: [] },
      },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Registry unavailable",
    );
    expect(container.querySelectorAll(".plugin-catalog-card")).toHaveLength(1);
    expect(container.querySelector('[role="img"]')?.getAttribute("title")).toContain("repo-cli");
  });
});
