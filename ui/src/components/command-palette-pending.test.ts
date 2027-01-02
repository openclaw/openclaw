/* @vitest-environment jsdom */

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { SessionsListResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { GatewayRequestHandler } from "../test-helpers/gateway-client.ts";
import {
  createSessionResult,
  enterQuery,
  expectPalettePromptMode,
  findPaletteOption,
  mountSearch,
  searchPalette,
  settlePalette,
  paletteInput,
  setInputValue,
  pressKey,
  registerCommandPaletteTestHooks,
  transcriptResult,
} from "./command-palette.test-support.ts";
import "./command-palette.tsx";

registerCommandPaletteTestHooks({ mockScroll: false });

function isArchive(params: unknown) {
  return isRecord(params) && isRecord(params.scope) && params.scope.archived === true;
}

const noSessions = async (): Promise<SessionsListResult> => ({
  ...createSessionResult("agent:main:unused", "Unused"),
  count: 0,
  sessions: [],
});

describe("CommandPalette pending searches", () => {
  it.each([false, true])(
    "debounces input until the final key or IME commit: %s",
    async (composing) => {
      const request = vi.fn(async (_method: string) => ({ sessions: [], results: [], models: [] }));
      const list = vi.fn(async () => null);
      const { palette, query } = await mountSearch({ methods: ["sessions.search"], request }, list);
      await enterQuery(palette, composing ? "plugins" : "");
      const original = query(".cmd-palette__search")!.textContent;
      const input = paletteInput(palette);
      if (composing) {
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      }
      for (const value of composing
        ? ["plugin"]
        : ["p", "pl", "plu", "plug", "plugi", "plugin", "plugins"]) {
        setInputValue(input, value);
        await palette.updateComplete;
        expect(input.value).toBe(value);
        expect(query(".cmd-palette__search")!.textContent).toBe(original);
        await vi.advanceTimersByTimeAsync(100);
        expect([list.mock.calls, request.mock.calls]).toEqual([[], []]);
      }
      if (composing) {
        await vi.advanceTimersByTimeAsync(200);
        expect(list).not.toHaveBeenCalled();
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(100);
      }
      await vi.advanceTimersByTimeAsync(99);
      expect(list).not.toHaveBeenCalled();
      await settlePalette(palette, 1);
      const search = composing ? "plugin" : "plugins";
      expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search }));
      expect(request.mock.calls.filter(([method]) => method === "sessions.search")).toHaveLength(1);
      expect(request).toHaveBeenCalledWith(
        "sessions.search",
        expect.objectContaining({ query: search }),
      );
      expect(findPaletteOption(palette, "Plugins", true)).toBeDefined();
    },
  );

  it.each([false, true])(
    "cancels prompt search before dispatch or ignores late results: %s",
    async (dispatched) => {
      const metadata = createDeferred<SessionsListResult | null>();
      const transcript = createDeferred<SessionsSearchResult>();
      const catalog = createDeferred<{
        models: { id: string; provider: string; name: string }[];
        refreshFailed: boolean;
      }>();
      const prompt = "zzfixtureunique\nExplain the findings in a new session.";
      const request = vi.fn((method: string) =>
        method === "sessions.search" ? transcript.promise : catalog.promise,
      );
      const list = vi.fn(() => metadata.promise);
      const { palette, query } = await mountSearch({ methods: ["sessions.search"], request }, list);
      await enterQuery(palette, "zzfixtureunique");
      await settlePalette(palette, dispatched ? 200 : 199);
      expect(list).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      expect(request).toHaveBeenCalledTimes(dispatched ? 2 : 0);

      const input = paletteInput(palette);
      setInputValue(input, prompt);
      await palette.updateComplete;
      const stale = createSessionResult("agent:main:stale", "zzfixtureunique stale session");
      metadata.resolve(stale);
      transcript.resolve({
        ...transcriptResult(stale, "zzfixtureunique stale transcript"),
        indexing: true,
        archivedTranscriptsExcluded: 2,
      });
      catalog.resolve({
        models: [{ id: "stale", provider: "fixture", name: prompt }],
        refreshFailed: true,
      });
      await settlePalette(palette, 100);

      expectPalettePromptMode(palette);
      expect(input.value).toBe(prompt);

      setInputValue(input, "zzfixtureunique");
      await palette.updateComplete;
      expectPalettePromptMode(palette);
      setInputValue(input, "");
      setInputValue(input, "zzfixtureunique");
      await palette.updateComplete;
      expect(query('[inert][aria-hidden="true"]')).toBeNull();
      expect(palette.querySelector('[role="listbox"]')?.textContent).not.toContain("stale");
      expect(query(".cmd-palette__source-error")).toBeNull();
      expect(list).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      expect(request).toHaveBeenCalledTimes(dispatched ? 2 : 0);
    },
  );

  it.each([
    [
      "starlmap observatory",
      "The starlamp arrives on Friday.",
      "Plan the observatory opening",
      ["star", "observ"],
    ],
    ["star starlight", "The star chart is ready.", "We watched the starlight.", ["star", "starl"]],
  ])(
    "finds a chat whose messages each match one word of %s",
    async (search, first, second, prefixes) => {
      const answered: unknown[] = [];
      const trip = createSessionResult("agent:main:trip", "Evening plans");
      let running: { query: unknown; reject: (error: Error) => void } | undefined;
      const { palette } = await mountSearch(
        {
          methods: ["sessions.search"],
          request: (method, params) => {
            if (method !== "sessions.search" || !isRecord(params) || isArchive(params)) {
              return { results: [], sessions: [], models: [] };
            }
            running?.reject(new Error("Replaced by a newer search"));
            const response = createDeferred<unknown>();
            const current = { query: params.query, reject: response.reject };
            running = current;
            setTimeout(() => {
              if (running !== current) {
                return;
              }
              running = undefined;
              answered.push(params.query);
              response.resolve(
                params.query === search
                  ? { results: [], sessions: [] }
                  : {
                      sessions: trip.sessions,
                      results: [first, second]
                        .filter((text) =>
                          text
                            .toLowerCase()
                            .split(" ")
                            .some((word) => word.startsWith(String(params.query))),
                        )
                        .flatMap((text) => transcriptResult(trip, text).results),
                    },
              );
            }, 10);
            return response.promise;
          },
        },
        noSessions,
      );
      await searchPalette(palette, search);
      await settlePalette(palette, 100);
      expect(answered).toEqual([search, ...prefixes]);
      expect(findPaletteOption(palette, "Evening plans")).toBeDefined();
    },
  );

  it("stops searching the words of replaced text", async () => {
    const word = createDeferred<unknown>();
    const stale = createSessionResult("agent:main:stale", "Stale chat");
    const fresh = createSessionResult("agent:main:fresh", "Fresh chat");
    const queries: unknown[] = [];
    const { palette } = await mountSearch(
      {
        methods: ["sessions.search"],
        request: (method, params) => {
          if (method !== "sessions.search" || !isRecord(params) || isArchive(params)) {
            return { results: [], sessions: [], models: [] };
          }
          queries.push(params.query);
          if (params.query === "star") {
            return word.promise;
          }
          return params.query === "copperfinch"
            ? transcriptResult(fresh, "The copperfinch sings.")
            : { results: [], sessions: [] };
        },
      },
      noSessions,
    );
    await searchPalette(palette, "starlmap observatory");
    expect(queries).toEqual(["starlmap observatory", "star"]);
    setInputValue(paletteInput(palette), "copperfinch");
    await settlePalette(palette);
    word.resolve(transcriptResult(stale, "The starlamp observatory opens."));
    await settlePalette(palette, 100);
    expect(queries).toEqual(["starlmap observatory", "star", "copperfinch"]);
    expect(findPaletteOption(palette, "Fresh chat")).toBeDefined();
    expect(findPaletteOption(palette, "Stale chat")).toBeUndefined();
    expect(palette.querySelector(".cmd-palette__source-error")).toBeNull();
  });

  it("keeps session search quiet until an empty result settles", async () => {
    const deferred = createDeferred<SessionsListResult | null>();
    const list = vi.fn(() => deferred.promise);
    const { palette, query, queryAll } = await mountSearch({}, list);
    await enterQuery(palette, "zzfixtureunique");
    const results = query('.cmd-palette__results[role="listbox"]')!;
    expect(results.getAttribute("aria-busy")).toBe("true");
    expect(palette.textContent).not.toMatch(/Searching sessions|No results/);
    await settlePalette(palette);
    expect(query('.cmd-palette__search [role="status"]')).toBeNull();
    expect(palette.textContent).not.toMatch(/Searching|No results/);
    expect(results.getAttribute("aria-busy")).toBe("true");
    expect(queryAll('[role="option"]')).toHaveLength(0);
    deferred.resolve({ ...createSessionResult("agent:main:fixture", "Unused"), sessions: [] });
    await settlePalette(palette, 0);
    expect(results.getAttribute("aria-busy")).toBe("false");
    expect(palette.textContent).not.toContain("Searching sessions");
    const empty = query(".cmd-palette__no-results")!;
    expect(empty.querySelector(".empty-state__title")?.textContent).toBe(
      "No results match your search.",
    );
    expect(empty.textContent).toContain("to compose a new session.");
    expect(empty.querySelector("button")).toBeNull();
  });

  it.each(["plugins", "models"])(
    "retains pending %s through typing and reopening without session search",
    async (source) => {
      const loaded = {
        models: [{ id: "fixture", provider: "fixture", name: "zzcatalog models" }],
        plugins: [{ id: "fixture", name: "zzcatalog plugins" }],
      };
      const catalog = createDeferred<typeof loaded>();
      const request = vi.fn((method: string) =>
        method === source + ".list" ? catalog.promise : { models: [], plugins: [] },
      );
      const list = vi.fn(async () => null);
      const { palette, query } = await mountSearch({ methods: ["plugins.list"], request }, list);
      palette.onSelectSession = undefined;
      await enterQuery(palette, "");
      expect(findPaletteOption(palette, "Plugins")).toBeDefined();
      expect(query('[aria-busy="true"]')).toBeNull();
      await searchPalette(palette, "zzcatalog");
      expect(palette.textContent).not.toMatch(/Searching|No results/);
      setInputValue(paletteInput(palette), "z");
      await palette.updateComplete;
      expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe(
        "true",
      );
      palette.togglePalette();
      palette.openPalette({
        value: "plugins",
        selectionStart: 7,
        selectionEnd: 7,
        selectionDirection: "none",
      });
      await settlePalette(palette);
      expect(paletteInput(palette).value).toBe("plugins");
      expect(findPaletteOption(palette, "Plugins")).toBeDefined();
      expect(findPaletteOption(palette, "New session", true)).toBeUndefined();
      expect(palette.textContent).not.toContain("Searching commands");
      expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe(
        source === "plugins" ? "true" : "false",
      );
      setInputValue(paletteInput(palette), "zzcatalog");
      catalog.resolve(loaded);
      await settlePalette(palette);
      expect(findPaletteOption(palette, "zzcatalog " + source)).toBeDefined();
      expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe(
        "false",
      );
      await searchPalette(palette, "zzmissing");
      expect(palette.textContent).toContain("No results match your search.");
      expect(request).toHaveBeenCalledTimes(2);
      expect(list).not.toHaveBeenCalled();
    },
  );

  function emptyTranscriptSearch(request: GatewayRequestHandler) {
    const roster = createSessionResult("agent:main:fixture", "Unused");
    const list = vi.fn<ApplicationContext["sessions"]["list"]>(async (options) =>
      options?.search ? { ...roster, sessions: [] } : roster,
    );
    return mountSearch({ methods: ["sessions.search"], request }, list);
  }

  it.each([
    ["partial", "OpenClaw couldn’t search all messages. Edit your search to try again."],
    ["model failure", "OpenClaw couldn’t load the model list. Edit your search to try again."],
  ] as const)("does not announce empty success for %s transcript results", async (name, notice) => {
    const { palette, query } = await emptyTranscriptSearch((method) => {
      if (method !== "sessions.search") {
        if (name === "model failure") {
          throw new Error("Model source unavailable");
        }
        return { models: [] };
      }
      if (name === "partial") {
        throw new Error("Transcript source unavailable");
      }
      return { results: [] };
    });
    await searchPalette(palette, "zzfixtureunique");
    expect(palette.textContent).toContain(notice);
    expect(query(".cmd-palette__no-results")).toBeNull();
  });

  it.each([false, true])(
    "keeps indexing quiet without declaring the search empty (archived %s)",
    async (archived) => {
      const { palette, query } = await emptyTranscriptSearch((method, params) =>
        method === "sessions.search"
          ? {
              results: [],
              indexing: isArchive(params) === archived,
            }
          : { models: [] },
      );
      await searchPalette(palette, "zzfixtureunique");
      expect(query('[role="listbox"]')?.getAttribute("aria-busy")).toBe("false");
      expect(query('.cmd-palette__search [role="status"]')).toBeNull();
      expect(palette.textContent).not.toMatch(/Searching|may be incomplete|No results/);
      palette.querySelector<HTMLButtonElement>(".cmd-palette__filter:nth-child(2)")!.click();
      await settlePalette(palette, 0);
      expect(palette.textContent).toContain("No results match your search.");
    },
  );

  it("shows the empty state when cold-stored transcripts were skipped", async () => {
    const { palette, query } = await emptyTranscriptSearch((method) =>
      method === "sessions.search"
        ? { results: [], archivedTranscriptsExcluded: 2 }
        : { models: [] },
    );
    await searchPalette(palette, "zzfixtureunique");
    expect(query(".cmd-palette__no-results")?.textContent).toContain(
      "No results match your search.",
    );
    expect(palette.textContent).not.toContain("Archived sessions");
  });

  it("coalesces session lists without making live reads wait for archived titles", async () => {
    const live = createDeferred<SessionsListResult | null>();
    const archived = createDeferred<SessionsListResult | null>();
    const result = createSessionResult("agent:main:latest", "zzlatest match");
    const list = vi.fn<ApplicationContext["sessions"]["list"]>(async (options) => {
      if (options?.search === "zzfirst") {
        return options.archivedFilter === "archived" ? archived.promise : live.promise;
      }
      return options?.archivedFilter === "archived" ? null : result;
    });
    const requests = () =>
      list.mock.calls.map(([options]) => [options?.search, options?.archivedFilter === "archived"]);
    const { palette, context } = await mountSearch();
    Object.assign(context.sessions, { list });
    await searchPalette(palette, "zzfirst");
    await searchPalette(palette, "zzsecond");
    await searchPalette(palette, "zzlatest");
    expect(requests()).toEqual([
      ["zzfirst", false],
      ["zzfirst", true],
    ]);
    live.resolve(null);
    await settlePalette(palette, 0);
    expect(requests()).toEqual([
      ["zzfirst", false],
      ["zzfirst", true],
      ["zzlatest", false],
    ]);
    expect(findPaletteOption(palette, "zzlatest match")).toBeDefined();
    archived.resolve(null);
    await settlePalette(palette, 0);
    expect(requests().at(-1)).toEqual(["zzlatest", true]);
    expect(requests()).toHaveLength(4);
  });

  it("does not let an old query settle or select rows during a newer debounce", async () => {
    const old = createDeferred<SessionsListResult | null>();
    const current = createDeferred<SessionsListResult | null>();
    const list = vi
      .fn<ApplicationContext["sessions"]["list"]>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    const { palette, query, queryAll } = await mountSearch({}, list);
    await searchPalette(palette, "zzold");
    const input = paletteInput(palette);
    setInputValue(input, "zznew");
    old.resolve(createSessionResult("agent:main:old", "zzold match"));
    await settlePalette(palette, 0);
    expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe("true");
    expect(queryAll('[role="option"]')).toHaveLength(0);
    pressKey(input, "Enter");
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "zznew" }));
    expect(palette.onSelectSession).not.toHaveBeenCalled();
    expect(palette.isOpen).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(list).toHaveBeenCalledTimes(2);
    current.resolve(createSessionResult("agent:main:new", "zznew match"));
    await settlePalette(palette, 0);
    expect(palette.textContent).not.toContain("zzold match");
    expect(findPaletteOption(palette, "zznew match")).toBeDefined();
    expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe("false");
    pressKey(input, "Enter");
    expect(palette.onSelectSession).toHaveBeenCalledExactlyOnceWith("agent:main:new");
  });

  it.each(["close", "detach", "short-query", "disconnect"])(
    "clears pending search on %s and ignores its late completion",
    async (action) => {
      const deferred = createDeferred<SessionsListResult | null>();
      const { palette, provider, query, setConnected } = await mountSearch(
        {},
        () => deferred.promise,
      );
      await searchPalette(palette, "zzfixtureunique");
      if (action === "close") {
        palette.togglePalette();
        palette.openPalette();
      } else if (action === "detach") {
        palette.remove();
        provider.append(palette);
        palette.openPalette();
      } else if (action === "disconnect") {
        setConnected(false);
      } else {
        setInputValue(paletteInput(palette), "z");
      }
      await palette.updateComplete;
      if (action === "short-query") {
        expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe(
          "true",
        );
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe(
        "false",
      );
      deferred.resolve(createSessionResult("agent:main:stale", "zzfixtureunique stale"));
      await settlePalette(palette, 0);
      expect(palette.textContent).not.toContain("Searching sessions");
      expect(findPaletteOption(palette, "zzfixtureunique stale")).toBeUndefined();
    },
  );

  it("retries a failed inventory while another source is still pending", async () => {
    const skills = createDeferred<{ skills: { skillKey: string; name: string }[] }>();
    const plugins = createDeferred<{
      plugins: { id: string; name: string; installed: boolean }[];
    }>();
    let pluginReads = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "skills.status") {
        return skills.promise;
      }
      if (method === "plugins.list") {
        if (++pluginReads === 1) {
          throw new Error("Fixture inventory failure");
        }
        return plugins.promise;
      }
      return { models: [] };
    });
    const { palette, query } = await mountSearch({
      methods: ["plugins.list", "skills.status"],
      request,
    });
    await searchPalette(palette, "Field Notes Plugin");
    expect(query(".cmd-palette__source-error")?.textContent).toContain("Couldn’t search plugins.");

    for (const value of ["Field Notes Plug", "Field Notes"]) {
      setInputValue(paletteInput(palette), value);
      await settlePalette(palette);
      expect(pluginReads).toBe(2);
      expect(request.mock.calls.filter(([method]) => method === "skills.status")).toHaveLength(1);
    }
    plugins.resolve({
      plugins: [{ id: "field-notes", name: "Field Notes Plugin", installed: true }],
    });
    await settlePalette(palette, 0);
    expect(findPaletteOption(palette, "Field Notes Plugin")).toBeDefined();
    expect(query(".cmd-palette__source-error")).toBeNull();
    expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe("true");

    skills.resolve({ skills: [{ skillKey: "field-notes", name: "Field Notes Skill" }] });
    await settlePalette(palette, 0);
    expect(findPaletteOption(palette, "Field Notes Skill")).toBeDefined();
    expect(query('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy")).toBe("false");
  });

  it("retains accepted skills on refresh failure and retires the retry on agent switch", async () => {
    const skills = (name: string) => ({ skills: [{ skillKey: "field-notes", name }] });
    const retired = createDeferred<ReturnType<typeof skills>>();
    let mainRead = 0;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method !== "skills.status") {
        return { models: [], plugins: [] };
      }
      if (
        params &&
        typeof params === "object" &&
        "agentId" in params &&
        params.agentId === "research"
      ) {
        return skills("Field Notes Research");
      }
      switch (++mainRead) {
        case 1:
          return skills("Field Notes Main");
        case 2:
          throw new Error("Fixture refresh failure");
        default:
          return retired.promise;
      }
    });
    const { context, emit, palette, query } = await mountSearch({
      methods: ["skills.status", "plugins.list"],
      request,
    });
    await searchPalette(palette, "Field Notes");
    expect(findPaletteOption(palette, "Field Notes Main")).toBeDefined();
    emit("chat.metadata.changed", { commandsChanged: true });
    await settlePalette(palette, 0);
    expect(findPaletteOption(palette, "Field Notes Main")).toBeDefined();
    expect(query(".cmd-palette__source-error")?.textContent).toContain("Couldn’t search skills.");

    setInputValue(paletteInput(palette), "Field Notes ");
    await settlePalette(palette);
    expect(mainRead).toBe(3);
    expect(request.mock.calls.filter(([method]) => method === "plugins.list")).toHaveLength(2);
    context.agentSelection.set("research");
    await settlePalette(palette);
    expect(findPaletteOption(palette, "Field Notes Main")).toBeUndefined();
    expect(findPaletteOption(palette, "Field Notes Research")?.getAttribute("href")).toBe(
      "/skills/installed/field-notes?agent=research",
    );
    retired.reject(new Error("Late failure should not be shown on Research"));
    await settlePalette(palette, 0);
    expect(query(".cmd-palette__source-error")).toBeNull();
    expect(findPaletteOption(palette, "Field Notes Research")).toBeDefined();
  });
});

describe("CommandPalette session search", () => {
  it("keeps the selected message when an edit is undone before debounce", async () => {
    const live = createSessionResult("agent:main:title", "Needle");
    const message = transcriptResult(createSessionResult("agent:main:body", "Notes"), "needle");
    const refresh = createDeferred<SessionsSearchResult>();
    const search = vi.fn(() => refresh.promise).mockResolvedValueOnce(message);
    const { palette, query } = await mountSearch(
      {
        methods: ["sessions.search"],
        request: (method, params) => {
          if (method !== "sessions.search") {
            return { models: [] };
          }
          return isArchive(params) ? { results: [] } : search();
        },
      },
      async () => live,
    );
    await searchPalette(palette, "needle");
    const input = paletteInput(palette);
    pressKey(input, "ArrowDown");
    await palette.updateComplete;
    const row = findPaletteOption(palette, "Notes")!;
    expect(query('[role="option"][aria-selected="true"]')).toBe(row);

    setInputValue(input, "needlex");
    await settlePalette(palette, 50);
    setInputValue(input, "needle");
    await settlePalette(palette);
    expect(search).toHaveBeenCalledTimes(2);
    expect(query('[role="option"][aria-selected="true"]')).toBe(row);
    expect(input.getAttribute("aria-activedescendant")).toBe(row.id);

    refresh.resolve({ sessions: [], results: [] });
    await settlePalette(palette, 0);
    expect(findPaletteOption(palette, "Notes")).toBeUndefined();
  });

  it.each(["click", "Enter", "merge", "full"])(
    "opens the chosen title once across message search: %s",
    async (action) => {
      const live = createSessionResult("agent:main:first", "Needle one");
      const sessions = Array.from({ length: action === "full" ? 10 : 2 }, (_, index) => ({
        ...live.sessions[0]!,
        key: `agent:main:chat-${index}`,
        displayName: `Needle chat ${index}`,
      }));
      const transcript = createDeferred<SessionsSearchResult>();
      const { palette, query } = await mountSearch(
        {
          methods: ["sessions.search"],
          request: (method) => (method === "sessions.search" ? transcript.promise : { models: [] }),
        },
        async () => ({ ...live, count: sessions.length, sessions }),
      );
      await searchPalette(palette, "needle");
      const input = paletteInput(palette);
      const last = sessions.at(-1)!;
      const row = findPaletteOption(palette, last.displayName)!;
      expect(row.getAttribute("href")).toBeTruthy();
      expect(query('[role="listbox"]')?.getAttribute("aria-busy")).toBe("true");
      expect(palette.textContent).not.toContain("Searching sessions");
      const finish = async () => {
        transcript.resolve(
          transcriptResult(createSessionResult("agent:main:exact", "Needle"), "needle"),
        );
        await settlePalette(palette, 0);
      };
      if (action === "click") {
        row.click();
      } else {
        for (let i = 1; i < sessions.length; i++) {
          pressKey(input, "ArrowDown");
          await palette.updateComplete;
        }
        if (action !== "Enter") {
          expect(query('[role="option"][aria-selected="true"]')).toBe(row);
          await finish();
          const options = palette.querySelectorAll('[role="option"]');
          expect(options).toHaveLength(action === "full" ? 10 : 3);
          expect(options[0]?.getAttribute("href")).toContain("exact");
          expect(options[options.length - 1]).toBe(row);
        }
        expect(query('[role="option"][aria-selected="true"]')).toBe(row);
        expect(input.getAttribute("aria-activedescendant")).toBe(row.id);
        pressKey(input, "Enter");
      }
      expect(palette.isOpen).toBe(false);
      if (action === "click" || action === "Enter") {
        await finish();
      }
      expect(palette.onSelectSession).toHaveBeenCalledExactlyOnceWith(last.key);
    },
  );

  it("offers titles while searching messages and merges without rescoring commands", async () => {
    const metadata = createSessionResult("agent:main:metadata", "needle");
    const contextOnly = createSessionResult("agent:main:context", "Unrelated title");
    const live = createDeferred<SessionsListResult>();
    const list = vi.fn(() => live.promise);
    const transcript = createDeferred<SessionsSearchResult>();
    const normalize = vi.spyOn(String.prototype, "normalize");
    const request = vi.fn((method: string) =>
      method === "models.list"
        ? { models: [{ id: "unused", provider: "fixture", name: "Unmatched fixture" }] }
        : transcript.promise,
    );
    const { palette } = await mountSearch({ methods: ["sessions.search"], request }, list);
    await searchPalette(palette, "needle");
    expect(list).toHaveBeenCalledOnce();
    expect(normalize.mock.contexts).toContain("unmatched fixture");
    normalize.mockClear();
    live.resolve({
      ...metadata,
      count: 2,
      totalCount: 2,
      sessions: [...metadata.sessions, ...contextOnly.sessions],
    });
    await settlePalette(palette, 0);
    expect(findPaletteOption(palette, "needle")).toBeDefined();
    expect(findPaletteOption(palette, "Unrelated title")).toBeUndefined();
    expect(
      palette.querySelector('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(palette.textContent).not.toContain("No results");
    transcript.resolve(
      transcriptResult(contextOnly, "The needle appears only in the conversation body."),
    );
    await settlePalette(palette, 0);
    expect(
      palette.querySelector('.cmd-palette__results[role="listbox"]')?.getAttribute("aria-busy"),
    ).toBe("false");
    const items = [...palette.querySelectorAll<HTMLElement>(".cmd-palette__item")];
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("needle");
    expect(items[1]?.textContent).toContain("Unrelated title");
    expect(items[1]?.getAttribute("href")).toContain("?message=message&transcript=context");
    expect(items[1]?.textContent).toContain("needle appears only in the conversation body");
    expect(palette.textContent).not.toMatch(
      /Search notices|may be incomplete|OpenClaw couldn’t finish the search/,
    );
    expect(normalize.mock.contexts).not.toContain("unmatched fixture");
    findPaletteOption(palette, "needle")!.click();
    expect(palette.onSelectSession).toHaveBeenCalledExactlyOnceWith("agent:main:metadata");
  });
});
