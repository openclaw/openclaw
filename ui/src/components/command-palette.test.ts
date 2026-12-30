/* @vitest-environment jsdom */

import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { ApplicationContext } from "../app/context.ts";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  startControlUiInteractionTiming,
} from "../app/interaction-timing.ts";
import {
  compactCronJobFixture,
  createCronJob,
  cronJobsListResponse,
} from "../test-helpers/cron.ts";
import { matchesFilter as contractMatchesFilter } from "./command-palette-contract.ts";
import {
  openPalette,
  createContext,
  createGateway,
  createSessionResult,
  enterQuery,
  expectPalettePromptMode,
  findPaletteOption,
  mountPalette,
  mountSearch,
  searchPalette,
  registerCommandPaletteTestHooks,
  settlePalette,
  paletteInput,
  setInputValue,
  pressKey,
  transcriptResult,
} from "./command-palette.test-support.ts";
import "./command-palette.tsx";
import {
  CUSTODIAN_PANEL_TOGGLE_EVENT,
  DESKTOP_PANEL_TOGGLE_EVENT,
} from "./panel-toggle-contract.ts";

const modelGateway = (request: (method: string, params: unknown) => unknown) =>
  createGateway(true, {
    methods: ["models.list"],
    request: (method, params) =>
      method === "models.list" ? request(method, params) : { results: [], sessions: [] },
  });

const modelResult = (id: string, name: string) => ({
  models: [{ provider: "fixture", id, name }],
});

async function mountModels(request: Parameters<typeof modelGateway>[0]) {
  const harness = modelGateway(request);
  const context = createContext(harness.gateway);
  return { ...harness, context, ...(await mountPalette(context)) };
}

function catalogRequest(catalogs: Record<string, unknown>) {
  return vi.fn(async (method: string) => {
    if (!Object.hasOwn(catalogs, method)) {
      throw new Error(`Unexpected method: ${method}`);
    }
    return catalogs[method];
  });
}

function automationPage(id: string, name: string) {
  return {
    ...cronJobsListResponse(),
    jobs: [compactCronJobFixture(createCronJob(id, name))],
    total: 1,
  };
}

function expectActive(palette: Parameters<typeof paletteInput>[0], row: Element | null) {
  expect(palette.querySelector('[role="option"][aria-selected="true"]')).toBe(row);
  expect(
    document.getElementById(paletteInput(palette).getAttribute("aria-activedescendant")!),
  ).toBe(row);
}

function agentContext(
  context: ApplicationContext,
  agents: { id: string; name: string; model?: { primary: string } }[],
  defaultId = "main",
) {
  return {
    ...context,
    agents: {
      ...context.agents,
      ensureList: async () => ({
        defaultId,
        mainKey: "main",
        scope: "per-sender" as const,
        agents,
      }),
    },
  };
}

describe("CommandPalette search", () => {
  registerCommandPaletteTestHooks();

  it.each([
    { code: "FORBIDDEN", message: "Access denied" },
    { code: "INVALID_REQUEST", message: "missing scope: operator.read" },
  ])("keeps other searches quiet after a refused automation read ($code)", async (error) => {
    const request = vi.fn(async (method: string) => {
      if (method === "cron.list") {
        throw new GatewayProtocolRequestError(error);
      }
      return { sessions: [], results: [], models: [] };
    });
    const { palette, query } = await mountSearch(
      { methods: ["cron.list", "sessions.search"], request },
      vi.fn(async () => ({ ...createSessionResult("agent:main:none", "None"), sessions: [] })),
    );

    await searchPalette(palette, "Travel plans");
    expect(query(".cmd-palette__source-error")).toBeNull();
    setInputValue(paletteInput(palette), "Summer travel");
    await settlePalette(palette);
    expect(query(".cmd-palette__source-error")).toBeNull();
    expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(1);
  });

  it("distinguishes a failed automation search from no matches and retries on edit", async () => {
    let reads = 0;
    const { palette, query } = await mountSearch(
      {
        methods: ["cron.list", "sessions.search"],
        request: async (method: string) => {
          if (method === "sessions.search") {
            return { sessions: [], results: [] };
          }
          if (method !== "cron.list") {
            return { models: [] };
          }
          if (++reads === 1) {
            throw new Error("unavailable");
          }
          return automationPage("nightly", "Nightly invoices");
        },
      },
      vi.fn(async () => ({ ...createSessionResult("agent:main:none", "None"), sessions: [] })),
    );

    await searchPalette(palette, "Nightly invoices");
    expect(query(".cmd-palette__source-error")?.textContent).toContain(
      "Couldn’t search automations. Edit your search to try again.",
    );
    expect(palette.textContent).not.toContain("No results match your search.");
    setInputValue(paletteInput(palette), "Nightly invoice");
    await settlePalette(palette);
    expect(findPaletteOption(palette, "Nightly invoices")).toBeDefined();
    expect(query(".cmd-palette__source-error")).toBeNull();
    expect(reads).toBe(2);
  });

  it("keeps the automation notice when sessions also fail", async () => {
    const { palette } = await mountSearch(
      {
        methods: ["cron.list", "sessions.search"],
        request: async (method: string) => {
          if (method === "cron.list") {
            throw new Error("Automations unavailable");
          }
          return { models: [], sessions: [], results: [] };
        },
      },
      async () => {
        throw new Error("Sessions unavailable");
      },
    );
    await searchPalette(palette, "Nightly invoices");
    expect(palette.textContent).toContain("Couldn’t search automations.");
    expect(palette.textContent).toContain("OpenClaw couldn’t finish the search.");
  });

  it("lazily searches compact automation names once per connection", async () => {
    const request = catalogRequest({
      "models.list": { models: [] },
      "cron.list": automationPage("nightly/invoices & receipts", "Nightly invoices"),
    });
    const empty = { ...createSessionResult("agent:main:none", "None"), sessions: [] };
    const { palette, emit, setConnected } = await mountSearch(
      { methods: ["cron.list"], request },
      vi.fn(async () => empty),
    );

    await searchPalette(palette, "nightly");
    await vi.waitFor(() => expect(palette.textContent).toContain("Nightly invoices"));
    const item = findPaletteOption(palette, "Nightly invoices");
    const search = "?job=nightly%2Finvoices%20%26%20receipts";
    expect(item?.getAttribute("href")).toBe(`/automations${search}`);
    item?.click();
    expect(palette.onNavigate).toHaveBeenCalledWith("cron", { search });

    await vi.advanceTimersByTimeAsync(60_000);
    await searchPalette(palette, "invoices");
    await vi.waitFor(() => expect(palette.textContent).toContain("Nightly invoices"));
    expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(1);

    emit("cron.inventory.changed");
    await vi.advanceTimersByTimeAsync(200);
    expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(2);
    setConnected(false);
    await palette.updateComplete;
    expect(findPaletteOption(palette, "Nightly invoices")).toBeDefined();
    expect(paletteInput(palette).value).toBe("invoices");
    setConnected(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(3);
  });

  it("shows model results while another catalog is still pending", async () => {
    const automations = createDeferred<ReturnType<typeof automationPage>>();
    const { palette } = await mountSearch({
      methods: ["cron.list", "models.list"],
      request: catalogRequest({
        "cron.list": automations.promise,
        "models.list": modelResult("needle", "Cafe\u0301 model"),
      }),
    });

    await searchPalette(palette, "CAFÉ");
    await vi.waitFor(() => expect(findPaletteOption(palette, "Cafe\u0301 model")).toBeDefined());
    expect(palette.querySelector('[role="listbox"]')?.getAttribute("aria-busy")).toBe("true");
    expect(palette.textContent).not.toContain("Searching commands");
    findPaletteOption(palette, "Cafe\u0301 model")?.click();
    expect(palette.onNavigate).toHaveBeenCalledWith("model-providers");

    await searchPalette(palette, "CAFÉ");
    automations.resolve(automationPage("needle-job", "Café automation"));
    await vi.waitFor(() => expect(findPaletteOption(palette, "Café automation")).toBeDefined());
    expect(findPaletteOption(palette, "Cafe\u0301 model")).toBeDefined();
    expect(palette.textContent).not.toContain("Searching commands");
  });

  it("keeps a pending model search when typing refreshes an expired command catalog", async () => {
    const pending = createDeferred<ReturnType<typeof modelResult>>();
    const request = vi.fn().mockReturnValue(pending.promise);
    const { palette } = await mountModels(request);
    await searchPalette(palette, "needle");
    expect(request).toHaveBeenCalledOnce();

    vi.setSystemTime(Date.now() + 30_001);
    setInputValue(paletteInput(palette), "needle model");
    await settlePalette(palette);
    expect.soft(request).toHaveBeenCalledOnce();

    pending.resolve(modelResult("needle", "Needle model"));
    await settlePalette(palette);
    expect(findPaletteOption(palette, "Needle model")).toBeDefined();
  });

  it("excludes agent primary models when selection is restricted", async () => {
    const { gateway } = modelGateway(() => ({
      models: [],
      modelSelectionPolicy: { restricted: true },
    }));
    const context = createContext(gateway);
    const { palette } = await mountPalette(
      agentContext(context, [
        { id: "reviewer", name: "Reviewer", model: { primary: "fixture/hidden" } },
      ]),
    );
    await searchPalette(palette, "fixture/hidden");
    expect(findPaletteOption(palette, "Reviewer")).toBeUndefined();
  });
  it("clears choices after a failed model-selection change and retries on input", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(modelResult("old", "Needle old"))
      .mockRejectedValueOnce(new Error("catalog unavailable"))
      .mockResolvedValueOnce(modelResult("new", "Needle new"));
    const { palette, query, emit } = await mountModels(request);
    await searchPalette(palette, "needle");
    expect(findPaletteOption(palette, "Needle old")).toBeDefined();

    emit("chat.metadata.changed", { modelSelectionChanged: true });
    await palette.updateComplete;
    expect(findPaletteOption(palette, "Needle old")).toBeUndefined();
    await settlePalette(palette);
    expect(query('.cmd-palette__search [role="status"]')?.textContent).toContain(
      "OpenClaw couldn’t load the model list. Edit your search to try again.",
    );
    expect(findPaletteOption(palette, "Needle old")).toBeUndefined();

    await searchPalette(palette, "needle");
    expect(findPaletteOption(palette, "Needle new")).toBeDefined();
    expect(findPaletteOption(palette, "Needle old")).toBeUndefined();
    expect(query(".cmd-palette__source-error")).toBeNull();
  });
  it.each(["agent", "source", "connection", "detach", "publication", "closed"])(
    "fences retained and pending catalog rows on %s replacement",
    async (replacement) => {
      const stale = createDeferred<ReturnType<typeof modelResult>>();
      const request = vi
        .fn()
        .mockResolvedValueOnce(modelResult("old", "Needle old"))
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValue(modelResult("new", "Needle new"));
      const harness = await mountModels(request);
      const { context, palette, provider, query } = harness;
      await searchPalette(palette, "needle");
      expect(findPaletteOption(palette, "Needle old")).toBeDefined();
      harness.emit("chat.metadata.changed", { modelCatalogChanged: true });
      await vi.advanceTimersByTimeAsync(200);
      if (replacement === "agent") {
        context.agentSelection.set("reviewer");
      } else if (replacement === "source") {
        const next = modelGateway(request);
        provider.setContext(createContext(next.gateway));
      } else if (replacement === "connection") {
        harness.setConnected(false);
      } else if (replacement === "detach") {
        palette.remove();
        harness.emit("chat.metadata.changed");
      } else if (replacement === "closed") {
        palette.togglePalette();
        harness.emit("chat.metadata.changed");
      } else {
        harness.emit("chat.metadata.changed");
      }
      await palette.updateComplete;
      if (replacement === "connection") {
        expect(findPaletteOption(palette, "Needle old")).toBeDefined();
        expect(palette.textContent).toContain(
          "Session search is unavailable without a Gateway connection.",
        );
      } else if (replacement !== "publication") {
        expect(findPaletteOption(palette, "Needle old")).toBeUndefined();
      }
      if (replacement === "connection") {
        harness.setConnected(true);
      } else if (replacement === "source") {
        expect(palette.isOpen).toBe(false);
        await openPalette(palette);
        expect(query<HTMLTextAreaElement>(".cmd-palette__input")?.value).toBe("");
        await enterQuery(palette, "needle");
      } else if (replacement === "detach") {
        provider.append(palette);
        await enterQuery(palette, "needle");
      } else if (replacement === "closed") {
        await enterQuery(palette, "needle");
      }
      await vi.advanceTimersByTimeAsync(200);
      stale.resolve(modelResult("stale", "Needle stale"));
      await settlePalette(palette);
      expect(findPaletteOption(palette, "Needle new")).toBeDefined();
      expect(findPaletteOption(palette, "Needle old")).toBeUndefined();
      expect(findPaletteOption(palette, "Needle stale")).toBeUndefined();
      if (replacement === "agent") {
        expect(request).toHaveBeenLastCalledWith("models.list", {
          view: "configured",
          agentId: "reviewer",
        });
      }
    },
  );

  it.each([false, true])(
    "moves a long query to Compose until Search is chosen (IME: %s)",
    async (ime) => {
      const list = vi.fn(async () => null);
      const { palette } = await mountSearch({ methods: ["sessions.search"] }, list);
      const query =
        "Search for this full sentence without starting a background session.\nKeep searching.";
      await openPalette(palette);
      const input = paletteInput(palette);
      if (ime) {
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      }
      setInputValue(input, query);
      if (ime) {
        await palette.updateComplete;
        expect(input.getAttribute("aria-controls")).toBe("cmd-palette-listbox");
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      }
      await settlePalette(palette);
      expectPalettePromptMode(palette);
      expect(list).not.toHaveBeenCalled();

      pressKey(input, "Tab", { cancelable: true });
      setInputValue(input, query + " Still searching.");
      await settlePalette(palette);
      expect(input.getAttribute("aria-controls")).toBe("cmd-palette-listbox");
      expect(list).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ search: query + " Still searching." }),
      );
      expect(palette.querySelector(".cmd-palette__create")).toBeNull();
    },
  );
  it("labels known sources only for matching session titles without changing selection", async () => {
    const title = "Launch checklist";
    const telegram = "agent:main:telegram:direct:private-peer";
    const discord = "agent:main:discord:channel:private-room:thread:private-thread";
    const result = createSessionResult(telegram, title);
    const row = result.sessions[0]!;
    const sessions = [
      { ...row, key: "agent:main:dashboard:draft", updatedAt: 3 },
      { ...row, key: "agent:main:private-provider:direct:private-peer", updatedAt: 2 },
      { ...row, key: discord, updatedAt: 4 },
      {
        ...row,
        updatedAt: 5,
        deliveryContext: { channel: "telegram", accountId: "private-account", to: "private-peer" },
      },
      {
        ...row,
        key: "agent:main:slack:channel:private-room",
        displayName: `${title} notes`,
        updatedAt: 6,
      },
    ];
    const { palette, queryAll } = await mountSearch({}, async () => ({
      ...result,
      count: sessions.length,
      sessions,
    }));
    await searchPalette(palette, title);
    const metadata = Array.from(queryAll(".cmd-palette__item-meta"), (el) => el.textContent);
    expect(metadata).toEqual(["main · via Telegram", "main · via Discord", "main", "main", "main"]);
    expect(palette.textContent).not.toMatch(/private-|agent:main/i);
    const input = paletteInput(palette);
    pressKey(input, "ArrowDown");
    await palette.updateComplete;
    pressKey(input, "Enter");
    expect(palette.onSelectSession).toHaveBeenCalledExactlyOnceWith(discord);
  });

  it("waits for two characters before searching sessions", async () => {
    const list = vi.fn(async () => createSessionResult("agent:main:test", "Test"));
    const { palette, query } = await mountSearch({ methods: ["sessions.search"] }, list);

    await searchPalette(palette, "n");

    expect(list).not.toHaveBeenCalled();
    expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe("false");
    expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-label")).toBe(
      query("textarea")?.getAttribute("aria-label"),
    );
    expect(palette.textContent).not.toContain("Searching sessions");
  });

  it.each([
    ["Reviewer", "agents", "/settings/agents/reviewer%2Eteam", "", true, ""],
    ["Workboard", "plugin-settings", "/settings/plugins/w%2Eb", "w.b", true, ""],
    ["Workboard", "plugins", "/plugins/ch_d29ya2JvYXJk", "workboard", false, "ch_d29ya2JvYXJk"],
  ])(
    "opens the selected %s destination by keyboard",
    async (label, route, pathname, pluginId, installed, catalogId) => {
      const plugin = {
        id: pluginId,
        name: "Workboard",
        installed,
        catalogId: catalogId || undefined,
      };
      const { gateway } = createGateway(true, {
        methods: ["plugins.list"],
        request: catalogRequest({
          "plugins.list": {
            plugins: pluginId ? [plugin] : [],
          },
        }),
      });
      const context = createContext(gateway, async () => null);
      const { palette, query } = await mountPalette({
        ...agentContext(context, [{ id: "reviewer.team", name: "Reviewer" }]),
        basePath: "/openclaw",
      });
      await searchPalette(palette, label);
      const item = query<HTMLElement>('[role="option"]');
      expect(item?.textContent).toContain(label);
      pressKey(paletteInput(palette), "Enter");
      expect(palette.onNavigate).toHaveBeenCalledExactlyOnceWith(route, {
        pathname: `/openclaw${pathname}`,
      });
      expect(palette.isOpen).toBe(false);
    },
  );

  it("links and navigates to the installed skill in the agent whose catalog was searched", async () => {
    const request = catalogRequest({
      "skills.status": { skills: [{ skillKey: "field.notes", name: "Field Notes" }] },
    });
    const { gateway } = createGateway(true, { methods: ["skills.status"], request });
    const context = createContext(gateway);
    context.agentSelection.set("research");
    const { palette } = await mountPalette({ ...context, basePath: "/operator" });

    await searchPalette(palette, "Field Notes");
    const item = findPaletteOption(palette, "Field Notes");
    expect(request).toHaveBeenCalledWith("skills.status", { agentId: "research" });
    expect(item?.getAttribute("href")).toBe(
      "/operator/skills/installed/field%2Enotes?agent=research",
    );
    pressKey(paletteInput(palette), "Enter");
    expect(palette.onNavigate).toHaveBeenCalledExactlyOnceWith("skills", {
      pathname: "/operator/skills/installed/field%2Enotes",
      search: "?agent=research",
    });
  });

  it("scrolls the current session result across search groups and stops after closing", async () => {
    const listed = createSessionResult("agent:main:scroll-target", "Needle topic");
    const transcript = transcriptResult(listed, "The payload appears in this conversation.");
    const { palette, query, queryAll } = await mountSearch(
      {
        methods: ["sessions.search"],
        request: async (method) => (method === "sessions.search" ? transcript : { models: [] }),
      },
      vi.fn(async () => listed),
    );
    for (const search of ["needle", "payload", "needle"]) {
      await searchPalette(palette, search);
      expect(queryAll('[role="option"]')).toHaveLength(1);
      expect(query(".cmd-palette__group-label")?.textContent?.includes("In messages")).toBe(
        search === "payload",
      );
      const row = query<HTMLElement>('[role="option"]')!;
      const scroll = vi.fn();
      Object.defineProperty(row, "scrollIntoView", { configurable: true, value: scroll });
      pressKey(paletteInput(palette), "ArrowDown");
      await palette.updateComplete;
      await vi.advanceTimersByTimeAsync(20);
      expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    }
    const row = query<HTMLElement>('[role="option"]')!;
    const scroll = vi.fn();
    Object.defineProperty(row, "scrollIntoView", { configurable: true, value: scroll });
    pressKey(paletteInput(palette), "ArrowDown");
    pressKey(paletteInput(palette), "Escape");
    await palette.updateComplete;
    await vi.advanceTimersByTimeAsync(20);
    expect(palette.isOpen).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
  });

  it.each(["before refresh", "after refresh", "after removal"])(
    "opens the current session choice after a trailing space (%s)",
    async (when) => {
      const bay = createSessionResult("agent:main:bay", "Zefiro Bay");
      const hill = createSessionResult("agent:main:hill", "Zefira Hill");
      const both = { ...bay, count: 2, sessions: [...bay.sessions, ...hill.sessions] };
      const removed = when === "after removal";
      const list = vi
        .fn<ApplicationContext["sessions"]["list"]>()
        .mockResolvedValueOnce(both)
        .mockResolvedValue(removed ? bay : both);
      const { palette } = await mountSearch({}, list);
      await searchPalette(palette, "zefi");
      const input = paletteInput(palette);
      pressKey(input, "ArrowDown");
      await palette.updateComplete;
      expectActive(palette, findPaletteOption(palette, "Zefira Hill")!);

      setInputValue(input, "zefi ");
      if (when !== "before refresh") {
        await settlePalette(palette);
        expect(list).toHaveBeenCalledTimes(2);
      }
      pressKey(input, "Enter");
      expect(palette.onSelectSession).toHaveBeenCalledExactlyOnceWith(
        removed ? "agent:main:bay" : "agent:main:hill",
      );
    },
  );

  it.each(["retain", "navigate"])(
    "keeps selection actionable across disappearing rows and surrogate-containing keys (%s)",
    async (interaction) => {
      const sessions = [0, 9].map(
        (id) =>
          createSessionResult(
            id ? `agent:main:qa-${id}` : "agent:main:topic:\ud800",
            `Agent QA ${id}`,
          ).sessions[0]!,
      );
      const roster = {
        ...createSessionResult("agent:main:qa-0", "Agent QA 0"),
        count: sessions.length,
        sessions,
      };
      const list = vi.fn<ApplicationContext["sessions"]["list"]>().mockResolvedValue(roster);
      const { palette, query, setConnected } = await mountSearch({}, list);
      await searchPalette(palette, "agent");
      const session = findPaletteOption(palette, "Agent QA 9")!;
      const sessionText = session.textContent;
      session.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" }));
      await palette.updateComplete;

      setConnected(false);
      await palette.updateComplete;
      expect(findPaletteOption(palette, "Agent QA 9")).toBe(session);
      const input = paletteInput(palette);
      expectActive(palette, session);
      list.mockResolvedValue({ ...roster, sessions: [], count: 0 });
      setConnected(true);
      await settlePalette(palette);
      expect(list).toHaveBeenCalledTimes(3);
      expect(findPaletteOption(palette, "Agent QA 9")).toBeUndefined();
      const first = query('[role="option"]');
      expectActive(palette, first);
      if (interaction === "navigate") {
        pressKey(input, "ArrowDown");
        await palette.updateComplete;
      }
      const fallbackSelection = query('[role="option"][aria-selected="true"]')?.textContent;

      setConnected(false);
      list.mockResolvedValue(roster);
      setConnected(true);
      await palette.updateComplete;
      await settlePalette(palette);
      expect(list).toHaveBeenCalledTimes(4);
      const active = query('[role="option"][aria-selected="true"]');
      expect(active?.textContent).toEqual(
        interaction === "retain" ? sessionText : fallbackSelection,
      );
      pressKey(input, "Enter");
      expect(palette.isOpen).toBe(false);
      if (interaction === "retain") {
        expect(palette.onSelectSession).toHaveBeenCalledWith("agent:main:qa-9");
      } else {
        expect(palette.onSelectSession).not.toHaveBeenCalled();
        expect(palette.onNavigate).toHaveBeenCalledOnce();
      }
    },
  );

  it("resolves the retained catalog selection after a shrinking refresh", async () => {
    const { gateway } = createGateway(true);
    const context = createContext(gateway);
    const roster = {
      defaultId: "a",
      mainKey: "main",
      scope: "per-sender" as const,
      agents: [
        { id: "a", name: "Review Alpha" },
        { id: "b", name: "Review Bravo" },
        { id: "c", name: "Review Charlie" },
      ],
    };
    const refresh = createDeferred<typeof roster>();
    const ensureList = vi.fn().mockResolvedValueOnce(roster).mockReturnValueOnce(refresh.promise);
    const { palette, query, queryAll } = await mountPalette({
      ...context,
      agents: { ...context.agents, ensureList },
    });
    await searchPalette(palette, "review");
    vi.setSystemTime(Date.now() + 30_001);
    const input = paletteInput(palette);
    setInputValue(input, "review ");
    await settlePalette(palette);
    for (let i = 0; i < 2; i++) {
      pressKey(input, "ArrowDown");
      await palette.updateComplete;
    }
    expect(query('[role="option"][aria-selected="true"]')?.textContent).toContain("Review Charlie");
    refresh.resolve({
      ...roster,
      agents: roster.agents.slice(2),
    });
    await vi.waitFor(() => expect(queryAll('[role="option"]')).toHaveLength(1));
    await palette.updateComplete;
    const remaining = query('[role="option"]');
    expectActive(palette, remaining);
    pressKey(input, "Enter");
    expect(palette.onNavigate).toHaveBeenCalledWith("agents", {
      pathname: "/settings/agents/c",
    });
    expect(palette.isOpen).toBe(false);
  });
  it("distinguishes model choices with hyphenated provider and model IDs", async () => {
    const { palette, query } = await mountSearch({
      methods: ["models.list"],
      request: vi.fn(async () => ({
        models: [
          { provider: "qa", id: "custom-model", name: "Needle Alpha" },
          { provider: "qa-custom", id: "model", name: "Needle Bravo" },
        ],
      })),
    });
    await searchPalette(palette, "needle");
    pressKey(paletteInput(palette), "ArrowDown");
    await palette.updateComplete;
    expect(query('[role="option"][aria-selected="true"]')?.textContent).toContain("Needle Bravo");
  });

  it.each(["titles", "messages"])(
    "keeps the other matches when the extra search for %s fails",
    async (failure) => {
      const archived = createSessionResult("agent:main:archive", "Lisbon");
      const trip = createSessionResult("agent:main:trip", "Trip to Lisboa");
      const titles = createDeferred<typeof trip>();
      const messages = vi.fn().mockResolvedValueOnce({ results: [], sessions: [] });
      if (failure === "messages") {
        messages.mockRejectedValue(new Error("Message lookup unavailable"));
      } else {
        messages.mockResolvedValue(transcriptResult(trip, "Arrived in Lisboa"));
      }
      const { palette, context } = await mountSearch({
        request: (method) => (method === "sessions.search" ? messages() : { models: [] }),
      });
      context.sessions.list = async (options) => {
        if (options?.archivedFilter === "archived") {
          return archived;
        }
        return options?.searchTitlesOnly ? titles.promise : { ...trip, count: 0, sessions: [] };
      };
      await searchPalette(palette, "Lisbon");
      expect(findPaletteOption(palette, "Lisbon")).toBeDefined();
      if (failure === "titles") {
        titles.reject(new Error("Title lookup unavailable"));
      } else {
        titles.resolve(trip);
      }
      await settlePalette(palette, 0);
      expect(findPaletteOption(palette, "Lisbon")).toBeDefined();
      const result = findPaletteOption(palette, "Trip to Lisboa");
      expect(result).toBeDefined();
      if (failure === "titles") {
        expect(result?.getAttribute("href")).toContain("?message=message&transcript=trip");
      }
    },
  );

  it("puts close matches first and fills remaining archive slots with message links", async () => {
    const session = (id: string, title = id) => createSessionResult("agent:main:" + id, title);
    const titles = session("ticket", "Cafe menu draft");
    titles.sessions.push(...session("route", "Cafe menu photos").sessions);
    const page = (a: string, b: string) => {
      const roster = session(a);
      roster.sessions.push(...session(b).sessions);
      const first = transcriptResult(roster, "The menu at the corner cafe.");
      const second = transcriptResult(session(b), "Café ☕ menu").results[0]!;
      return {
        ...first,
        results: [
          { ...first.results[0]!, role: "user", score: 1.1 },
          { ...second, messageId: "weak", snippet: "Cafe with a new menu." },
          second,
        ],
      };
    };
    const { palette, context, queryAll } = await mountSearch({
      request: (method, params) => {
        if (method !== "sessions.search") {
          return { models: [] };
        }
        if (isRecord(params) && isRecord(params.scope) && params.scope.archived === true) {
          const archived = page("Lisbon", "Paris");
          for (const row of archived.sessions ?? []) {
            row.archived = true;
          }
          return archived;
        }
        return page("Vienna", "Berlin");
      },
    });
    context.sessions.list = async (options) =>
      options?.archivedFilter === "archived" ? titles : { ...titles, sessions: [], count: 0 };
    await searchPalette(palette, "cafe menu");
    const rows = [...queryAll(".cmd-palette__item--session")];
    expect(rows.map((row) => row.querySelector(".cmd-palette__item-title")?.textContent)).toEqual([
      "Cafe menu draft",
      "Cafe menu photos",
      "Berlin",
      "Vienna",
      "Paris",
    ]);
    expect(rows.at(-1)?.textContent).toContain("Archived");
    expect(rows.at(-1)?.getAttribute("href")).toContain("?message=message&transcript=Paris");
  });

  it("keeps the archived excerpt in Messages when titles fill All and the live list fails", async () => {
    const chat = createSessionResult("agent:main:trip", "Ferry notes");
    chat.sessions[0]!.archived = true;
    const titles = ["Ferry notes", "Ferry plans", "Ferry tickets"].flatMap(
      (title, i) =>
        createSessionResult(i ? "agent:main:ferry" + i : "agent:main:trip", title).sessions,
    );
    const { palette, context, queryAll } = await mountSearch({
      request: (method, params) => {
        if (method !== "sessions.search") {
          return { models: [] };
        }
        return isRecord(params) && isRecord(params.scope) && params.scope.archived
          ? transcriptResult(chat, "Take the last ferry")
          : { sessions: [], results: [] };
      },
    });
    context.sessions.list = async (options) => {
      if (options?.archivedFilter === "archived") {
        return { ...chat, sessions: titles, count: titles.length };
      }
      throw new Error("Live list unavailable");
    };
    await searchPalette(palette, "ferry");
    expect(palette.textContent).toContain("couldn’t finish the search");
    expect(queryAll(".cmd-palette__item--session")).toHaveLength(3);
    expect(palette.textContent).not.toContain("Take the last ferry");
    palette.querySelector<HTMLButtonElement>(".cmd-palette__filter:last-child")!.click();
    await palette.updateComplete;
    expect(queryAll(".cmd-palette__item--session")).toHaveLength(1);
    expect(findPaletteOption(palette, "Ferry notes")?.getAttribute("href")).toContain(
      "?message=message&transcript=trip",
    );
  });

  it("searches messages when archived titles fail and counts only whole non-final words", async () => {
    const far = createSessionResult("agent:main:far", "Catering");
    const near = createSessionResult("agent:main:near", "Pets");
    const { palette, context, queryAll } = await mountSearch({
      request: (method, params) => {
        if (method !== "sessions.search") {
          return { models: [] };
        }
        if (!isRecord(params) || !isRecord(params.scope) || !params.scope.archived) {
          throw new Error("Live messages unavailable");
        }
        return {
          sessions: [...far.sessions, ...near.sessions],
          results: [
            ...transcriptResult(far, "Ferry catering was excellent but the cat stayed home.")
              .results,
            ...transcriptResult(near, "Ferry carried our cat.").results,
          ],
        };
      },
    });
    context.sessions.list = async (options) => {
      if (options?.archivedFilter === "archived") {
        throw new Error("List unavailable");
      }
      return { ...near, sessions: [], count: 0 };
    };
    await searchPalette(palette, "cat ferry");
    expect(palette.textContent).toContain("couldn’t search all messages");
    expect(queryAll(".cmd-palette__item-title")[0]?.textContent).toBe("Pets");
  });

  it.each(["typo retry", "archive refresh", "title refresh"])(
    "keeps completed results available during %s",
    async (pending) => {
      const refresh = pending !== "typo retry";
      const delayed = createDeferred<unknown>();
      const trip = createSessionResult("agent:main:trip", "Island trip");
      trip.sessions[0]!.archived = true;
      const other = createSessionResult("agent:main:boat", "Boat trip");
      other.sessions[0]!.archived = true;
      const page = transcriptResult(trip, "Last ferry");
      const second = transcriptResult(other, "Last ferry");
      const live = createDeferred<unknown>();
      let refreshing = false;
      const { palette, context } = await mountSearch({
        methods: ["sessions.search"],
        request: (method, params) => {
          if (method !== "sessions.search" || !isRecord(params)) {
            return { models: [] };
          }
          if (isRecord(params.scope) && params.scope.archived) {
            return refreshing
              ? delayed.promise
              : {
                  results: [...page.results, ...second.results],
                  sessions: [...trip.sessions, ...other.sessions],
                };
          }
          if (refreshing) {
            return live.promise;
          }
          return params.query === "last ferry" ? { results: [], sessions: [] } : delayed.promise;
        },
      });
      const active = createSessionResult("agent:main:tickets", "Last ferry tickets");
      const updated = createSessionResult("agent:main:tickets", "Last ferry booking");
      context.sessions.list = async (options) => {
        if (!refresh || options?.archivedFilter) {
          return { ...active, sessions: [], count: 0 };
        }
        return refreshing ? updated : active;
      };
      try {
        await searchPalette(palette, "last ferry");
        const input = paletteInput(palette);
        if (refresh) {
          pressKey(input, "ArrowDown");
          await palette.updateComplete;
          refreshing = true;
          setInputValue(input, "last ferry ");
          await settlePalette(palette);
          pressKey(input, "ArrowDown");
          await palette.updateComplete;
          expectActive(palette, findPaletteOption(palette, "Boat trip")!);
          live.resolve({ results: [], sessions: [] });
          await settlePalette(palette, 0);
        }
        expectActive(palette, findPaletteOption(palette, refresh ? "Boat trip" : "Island trip")!);
        if (pending === "title refresh") {
          palette.querySelector<HTMLButtonElement>(".cmd-palette__filter:nth-child(2)")!.click();
          await settlePalette(palette, 0);
          expect(findPaletteOption(palette, "Last ferry booking")).toBeDefined();
          expect(findPaletteOption(palette, "Last ferry tickets")).toBeUndefined();
          return;
        }
        pressKey(input, "Enter");
        const key = refresh ? "boat" : "trip";
        expect(palette.onNavigate).toHaveBeenCalledWith("chat", {
          pathname: `/chat/main/${key}`,
          search: `?message=message&transcript=${key}`,
          hash: "#hit=entry",
        });
      } finally {
        delayed.resolve({ results: [], sessions: [] });
      }
    },
  );

  it.each(["success", "failure", "late title"] as const)(
    "keeps live results and the keyboard choice when archived search ends with %s",
    async (outcome) => {
      const archived = createDeferred<ReturnType<typeof createSessionResult>>();
      const message = createSessionResult("agent:main:message", "Older conversation");
      const late = outcome === "late title";
      message.sessions[0]!.archived = late;
      const { gateway } = createGateway(true, {
        methods: ["sessions.search"],
        request: (method, params) => {
          if (method !== "sessions.search") {
            return { models: [] };
          }
          const archive =
            isRecord(params) && isRecord(params.scope) && params.scope.archived === true;
          return archive === late
            ? transcriptResult(message, "Needle in a message")
            : { results: [], sessions: [] };
        },
      });
      const context = createContext(gateway);
      context.sessions.list = vi.fn(async (options) =>
        options?.archivedFilter === "archived"
          ? archived.promise
          : createSessionResult("agent:main:needle", "Needle conversation"),
      );
      const { palette } = await mountPalette(context);
      try {
        await searchPalette(palette, "needle");
        expect(findPaletteOption(palette, "Needle conversation")).toBeDefined();
        pressKey(paletteInput(palette), "ArrowDown");
        await palette.updateComplete;
        expectActive(palette, findPaletteOption(palette, "Older conversation")!);
      } finally {
        if (late) {
          archived.resolve(createSessionResult("agent:main:message", "Archived needle"));
        } else if (outcome === "success") {
          archived.resolve(createSessionResult("agent:main:archive", "Archived needle"));
        } else {
          archived.reject(new Error("Archive lookup unavailable"));
        }
        await settlePalette(palette);
      }
      expect(findPaletteOption(palette, "Needle conversation")).toBeDefined();
      expectActive(palette, findPaletteOption(palette, "Older conversation")!);
      expect(palette.textContent).not.toContain("OpenClaw couldn’t finish the search.");
      expect(Boolean(findPaletteOption(palette, "Archived needle"))).toBe(outcome === "success");
      if (late) {
        expect(findPaletteOption(palette, "Older conversation")?.getAttribute("href")).toContain(
          "?message=message&transcript=message",
        );
        pressKey(paletteInput(palette), "ArrowUp");
        await palette.updateComplete;
        expectActive(palette, findPaletteOption(palette, "Needle conversation")!);
        expect(findPaletteOption(palette, "Archived needle")).toBeDefined();
        expect(findPaletteOption(palette, "Older conversation")).toBeUndefined();
        return;
      }
      pressKey(paletteInput(palette), "Enter");
      expect(palette.onNavigate).toHaveBeenCalledWith("chat", {
        pathname: "/chat/main/message",
        search: "?message=message&transcript=message",
        hash: "#hit=entry",
      });
    },
  );

  it.each([false, true])("shows session search recovery (via Compose: %s)", async (viaCompose) => {
    const query = "plugins";
    const list = vi
      .fn<ApplicationContext["sessions"]["list"]>()
      .mockRejectedValueOnce(new Error("store needs doctor migration"))
      .mockResolvedValueOnce(createSessionResult("agent:main:zz", "Recovered chat"));
    const { palette } = await mountSearch({}, list);
    await searchPalette(palette, query);

    expect(list).toHaveBeenCalledOnce();
    expect(palette.textContent).toContain(
      "OpenClaw couldn’t finish the search. Edit your search to try again.",
    );
    expect(palette.textContent).not.toContain("No results");
    expect(findPaletteOption(palette, "Plugins")).toBeDefined();

    const input = paletteInput(palette);
    if (viaCompose) {
      pressKey(input, "Tab", { cancelable: true });
      setInputValue(input, `${query}\nExplain what needs to be repaired in a new session.`);
      await settlePalette(palette);
      expectPalettePromptMode(palette);
      expect(list).toHaveBeenCalledOnce();
    }

    setInputValue(input, "zz", true);
    if (viaCompose) {
      pressKey(input, "Tab", { cancelable: true });
      await palette.updateComplete;
      expect(palette.textContent).not.toContain("OpenClaw couldn’t finish the search.");
    }
    await settlePalette(palette);
    expect(palette.textContent).not.toContain("OpenClaw couldn’t finish the search.");
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "zz" }));
    expect(palette.textContent).toContain("Recovered chat");
  });

  it("opens the selected result with mobile Return after input-method confirmation", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPad");
    const { palette } = await mountSearch();
    await searchPalette(palette, "settings");
    const input = paletteInput(palette);
    for (const modifiers of [{ shiftKey: true }, { metaKey: true }]) {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(palette.isOpen).toBe(true);
    }
    const compositionEnd = new CompositionEvent("compositionend", { bubbles: true });
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(compositionEnd);
    const confirmation = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 13,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(confirmation, "timeStamp", { value: compositionEnd.timeStamp + 1 });
    input.dispatchEvent(confirmation);
    expect(confirmation.defaultPrevented).toBe(false);
    expect(palette.isOpen).toBe(true);
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    pressKey(input, "Enter");
    expect(palette.onNavigate).toHaveBeenCalledExactlyOnceWith("profile");
    expect(palette.isOpen).toBe(false);
  });

  it("flushes a new query on Enter without selecting the retained command", async () => {
    const { palette } = await mountSearch();
    await searchPalette(palette, "plugins");

    const input = paletteInput(palette);
    setInputValue(input, "settings");
    await palette.updateComplete;
    const stale = findPaletteOption(palette, "Plugins")!;
    expect(stale.getAttribute("aria-disabled")).toBe("true");
    stale.click();
    expect(palette.onNavigate).not.toHaveBeenCalled();

    pressKey(input, "Enter");
    await palette.updateComplete;
    expect(palette.onNavigate).toHaveBeenCalledExactlyOnceWith("profile");
    expect(palette.isOpen).toBe(false);
  });

  it.each([
    ["desktop", true, "Desktop", DESKTOP_PANEL_TOGGLE_EVENT],
    ["openclaw", false, "Ask OpenClaw", CUSTODIAN_PANEL_TOGGLE_EVENT],
  ] as const)("opens the %s panel action", async (query, desktop, label, event) => {
    const { palette } = await mountSearch();
    palette.desktopAvailable = desktop;
    palette.custodianAvailable = !desktop;
    await searchPalette(palette, query);
    const listener = vi.fn();
    window.addEventListener(event, listener);
    try {
      findPaletteOption(palette, label, true)?.click();
    } finally {
      window.removeEventListener(event, listener);
    }
    expect(listener).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ detail: { open: true } }),
    );
  });

  it("finishes search_session timing at the first visible title result even when selected before transcript search settles", async () => {
    let activeTranscript = createDeferred<unknown>();
    const list = vi.fn(async () => createSessionResult("agent:main:observatory", "Observatory"));
    const archive = createDeferred<unknown>();
    const recorded: Array<{ interaction?: string; outcome?: string; durationMs?: number }> = [];
    const { palette, gateway } = await mountSearch(
      {
        methods: ["sessions.search", CONTROL_UI_INTERACTIONS_METHOD],
        request: async (method: string, params?: unknown) => {
          if (method === "sessions.search") {
            if (isRecord(params) && isRecord(params.scope) && params.scope.archived) {
              return await archive.promise;
            }
            return await activeTranscript.promise;
          }
          if (method === CONTROL_UI_INTERACTIONS_METHOD && params && typeof params === "object") {
            const samples = (params as { samples?: Array<Record<string, unknown>> }).samples;
            if (Array.isArray(samples)) {
              recorded.push(...(samples as typeof recorded));
            }
            return { accepted: samples?.length ?? 0 };
          }
          return undefined;
        },
      },
      list,
    );
    const timingGateway = {
      get snapshot() {
        return {
          ...gateway.snapshot,
          hello: {
            features: { methods: ["sessions.search", CONTROL_UI_INTERACTIONS_METHOD] },
            auth: { role: "operator", scopes: ["operator.write"] },
          },
        };
      },
      get connectionRevision() {
        return gateway.connectionRevision;
      },
      subscribe: (listener: () => void) => gateway.subscribe(listener),
    } as unknown as Parameters<typeof startControlUiInteractionTiming>[0];
    const stopTiming = startControlUiInteractionTiming(
      timingGateway,
      {
        getState: () => ({ location: { pathname: "/overview" } }),
        subscribe: () => () => {},
      },
      "",
      () => true,
    );
    try {
      await openPalette(palette);
      await enterQuery(palette, "observatory");
      await vi.advanceTimersByTimeAsync(200);
      await palette.updateComplete;
      const option = findPaletteOption(palette, "Observatory");
      expect(option).toBeDefined();

      // Selecting the visible title result closes the palette while transcript search is still pending.
      option!.click();
      await palette.updateComplete;
      expect(palette.isOpen).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        recorded.filter((s) => s.interaction === "search_session" && s.outcome === "ok"),
      ).toHaveLength(1);

      // Under the Messages filter, chat titles are hidden so closing while transcript search is pending must cancel instead of finishing early.
      activeTranscript.resolve({ results: [], sessions: [] });
      activeTranscript = createDeferred<unknown>();
      await openPalette(palette);
      await enterQuery(palette, "o");
      await vi.advanceTimersByTimeAsync(200);
      await palette.updateComplete;
      const messagesTab = [
        ...document.querySelectorAll<HTMLButtonElement>(".cmd-palette__filter"),
      ].find((btn) => btn.textContent?.includes("Messages"));
      expect(messagesTab).toBeDefined();
      messagesTab!.click();
      await palette.updateComplete;
      setInputValue(paletteInput(palette), "observatory", true);
      await palette.updateComplete;
      await vi.advanceTimersByTimeAsync(200);
      await palette.updateComplete;
      expect(findPaletteOption(palette, "Observatory")).toBeUndefined();
      pressKey(paletteInput(palette), "Escape");
      await palette.updateComplete;
      expect(palette.isOpen).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        recorded.filter((s) => s.interaction === "search_session" && s.outcome === "ok"),
      ).toHaveLength(1);

      // Switching from Messages to Sessions mid-search reveals the cached title and settles search_session:ok.
      expect(contractMatchesFilter({ category: "archived" }, "sessions")).toBe(true);
      activeTranscript.resolve({ results: [], sessions: [] });
      activeTranscript = createDeferred<unknown>();
      await openPalette(palette);
      await enterQuery(palette, "o");
      await vi.advanceTimersByTimeAsync(200);
      await palette.updateComplete;
      const messagesTab2 = [
        ...document.querySelectorAll<HTMLButtonElement>(".cmd-palette__filter"),
      ].find((btn) => btn.textContent?.includes("Messages"));
      messagesTab2!.click();
      await palette.updateComplete;
      setInputValue(paletteInput(palette), "observatory", true);
      await vi.advanceTimersByTimeAsync(200);
      await palette.updateComplete;
      expect(findPaletteOption(palette, "Observatory")).toBeUndefined();
      const sessionsTab = [
        ...document.querySelectorAll<HTMLButtonElement>(".cmd-palette__filter"),
      ].find((btn) => btn.textContent?.includes("Sessions"));
      expect(sessionsTab).toBeDefined();
      sessionsTab!.click();
      await palette.updateComplete;
      const revealedOption = findPaletteOption(palette, "Observatory");
      expect(revealedOption).toBeDefined();
      revealedOption!.click();
      await palette.updateComplete;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        recorded.filter((s) => s.interaction === "search_session" && s.outcome === "ok"),
      ).toHaveLength(2);

      activeTranscript.resolve(
        transcriptResult(createSessionResult("agent:main:notes", "Notes"), "Catching the ferry"),
      );
      await searchPalette(palette, "ferry");
      findPaletteOption(palette, "Notes")!.click();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        recorded.filter((s) => s.interaction === "search_session" && s.outcome === "ok"),
      ).toHaveLength(3);
    } finally {
      archive.resolve({ results: [], sessions: [] });
      activeTranscript.resolve({ results: [], sessions: [] });
      stopTiming();
    }
  });
});
