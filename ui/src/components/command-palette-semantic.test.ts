/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  createSessionResult,
  enterQuery,
  findPaletteOption,
  mountSearch,
  searchPalette,
  settlePalette,
  paletteInput,
  setInputValue,
  registerCommandPaletteTestHooks,
  transcriptResult,
} from "./command-palette.test-support.ts";
import "./command-palette.tsx";

registerCommandPaletteTestHooks();

const listed = createSessionResult("agent:main:listed", "Heating schedule");
const relatedRow = (key: string, displayName: string): GatewaySessionRow => ({
  key: `agent:main:${key}`,
  kind: "direct",
  sessionId: key,
  displayName,
  updatedAt: 1,
});
const semanticAnswer = (rows: GatewaySessionRow[], semantic = "ok") => ({
  results: [],
  semantic,
  semanticResults: rows.map((row, index) => ({
    sessionKey: row.key,
    sessionId: row.sessionId,
    snippet: `Radiator plan for ${row.displayName}`,
    score: 1 - index / 10,
  })),
  sessions: rows,
});
const isSemantic = (params: unknown) =>
  (params as { mode?: string } | undefined)?.mode === "semantic";
const groupLabels = (palette: Element) =>
  [...palette.querySelectorAll(".cmd-palette__group-label")].map((label) =>
    label.firstChild?.textContent?.trim(),
  );

describe("CommandPalette related sessions", () => {
  it("renders literal results first, then appends unseen related sessions", async () => {
    const semantic = createDeferred<unknown>();
    const request = vi.fn(async (method: string, params?: unknown) =>
      method !== "sessions.search"
        ? { models: [] }
        : isSemantic(params)
          ? semantic.promise
          : transcriptResult(listed, "the heating starts at six"),
    );
    const { palette } = await mountSearch(
      { methods: ["sessions.search"], request },
      vi.fn(async () => listed),
    );
    await searchPalette(palette, "heating");

    expect(request).toHaveBeenCalledWith(
      "sessions.search",
      expect.objectContaining({ query: "heating", mode: "semantic", limit: 25 }),
    );
    expect(findPaletteOption(palette, "Heating schedule")).toBeDefined();
    expect(groupLabels(palette)).not.toContain("Related by meaning");

    semantic.resolve(semanticAnswer([listed.sessions[0]!, relatedRow("boiler", "Boiler service")]));
    await settlePalette(palette, 0);

    expect(groupLabels(palette).at(-1)).toBe("Related by meaning");
    // The listed session already appears in a literal group.
    const options = [...palette.querySelectorAll('[role="option"]')];
    expect(
      options.filter((option) => option.textContent?.includes("Heating schedule")),
    ).toHaveLength(1);
    const related = findPaletteOption(palette, "Boiler service")!;
    expect(related.textContent).toContain("Radiator plan for Boiler service");
    expect(options.at(-1)).toBe(related);

    related.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(palette.onSelectSession).toHaveBeenCalledExactlyOnceWith("agent:main:boiler");
  });

  it.each([
    ["disabled", () => semanticAnswer([relatedRow("boiler", "Boiler service")], "disabled")],
    ["unavailable", () => semanticAnswer([relatedRow("boiler", "Boiler service")], "unavailable")],
    [
      "rejected",
      () => Promise.reject(Object.assign(new Error("closed schema"), { code: "INVALID_REQUEST" })),
    ],
  ])("adds nothing when semantic search is %s", async (_status, answer) => {
    const { palette } = await mountSearch(
      {
        methods: ["sessions.search"],
        request: async (method, params) =>
          method !== "sessions.search"
            ? { models: [] }
            : isSemantic(params)
              ? answer()
              : transcriptResult(listed, "the heating starts at six"),
      },
      vi.fn(async () => listed),
    );
    await searchPalette(palette, "heating");
    await settlePalette(palette, 0);

    expect(findPaletteOption(palette, "Heating schedule")).toBeDefined();
    expect(findPaletteOption(palette, "Boiler service")).toBeUndefined();
    expect(groupLabels(palette)).not.toContain("Related by meaning");
    expect(palette.querySelector(".cmd-palette__source-error")).toBeNull();
  });

  it("ignores a related answer for an older query", async () => {
    const stale = createDeferred<unknown>();
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method !== "sessions.search") {
        return { models: [] };
      }
      if (!isSemantic(params)) {
        return { results: [], sessions: [] };
      }
      return (params as { query: string }).query === "heating"
        ? stale.promise
        : semanticAnswer([relatedRow("current", "Current plan")]);
    });
    const { palette } = await mountSearch(
      { methods: ["sessions.search"], request },
      vi.fn(async () => listed),
    );
    await searchPalette(palette, "heating");
    setInputValue(paletteInput(palette), "radiators");
    await settlePalette(palette);
    stale.resolve(semanticAnswer([relatedRow("stale", "Stale plan")]));
    await settlePalette(palette, 0);

    expect(findPaletteOption(palette, "Current plan")).toBeDefined();
    expect(findPaletteOption(palette, "Stale plan")).toBeUndefined();
  });

  it("skips semantic search for queries shorter than three characters", async () => {
    const request = vi.fn(async (method: string) =>
      method === "sessions.search" ? { results: [], sessions: [] } : { models: [] },
    );
    const { palette } = await mountSearch(
      { methods: ["sessions.search"], request },
      vi.fn(async () => listed),
    );
    await enterQuery(palette, "he");
    await settlePalette(palette);

    const searches = request.mock.calls.filter(([method]) => method === "sessions.search");
    expect(searches).toHaveLength(1);
    expect(searches.some(([, params]) => isSemantic(params))).toBe(false);
  });
});
