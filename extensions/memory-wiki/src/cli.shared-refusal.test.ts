import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWikiCli } from "./cli.js";
import { memoryReferenceLookup } from "./query-memory-provider.js";
import { getMemoryWikiPage, searchMemoryWiki } from "./query.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";
import { createWikiSearchTool } from "./tool.js";

const { openProvider, isNative, openManager } = vi.hoisted(() => ({
  openProvider: vi.fn(),
  isNative: vi.fn(async () => true),
  openManager: vi.fn(),
}));
// mock-isolation: Keep CLI and query owners real; isolate the memory-provider boundary.
vi.mock("openclaw/plugin-sdk/memory-host-search", () => ({
  getActiveMemoryProvider: openProvider,
  isActiveMemoryProviderNative: isNative,
  getActiveMemorySearchManager: openManager,
}));
const { createVault } = createMemoryWikiTestHarness();
afterEach(() => {
  vi.restoreAllMocks();
  isNative.mockResolvedValue(true);
  openManager.mockReset();
  process.exitCode = undefined;
});

describe("shared Wiki CLI read diagnostics", () => {
  it.each([false, true])("keeps output shape and exit status (json=%s)", async (json) => {
    const vault = await createVault({
      initialize: true,
      config: { search: { backend: "shared", corpus: "all" }, render: { createDashboards: false } },
    });
    await vault.page(
      "entities/quartz.md",
      { id: "quartz", title: "Quartz", type: "entity" },
      "# Quartz\n\nQuartz local note.\n",
    );
    const cfg = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
    for (const scenario of [
      "refused",
      "open failure",
      "no provider",
      "empty provider error",
      "blank provider error",
      "information",
      "empty",
    ] as const) {
      const reason =
        scenario === "refused"
          ? "memory-lancedb: stored memories were not searched: host operations cannot read stored memories"
          : "Synthetic backend read unavailable";
      openProvider.mockReset();
      if (scenario === "open failure") {
        openProvider.mockRejectedValue(new Error(reason));
      } else if (
        ["no provider", "empty provider error", "blank provider error"].includes(scenario)
      ) {
        openProvider.mockResolvedValue({
          provider: null,
          error:
            scenario === "empty provider error"
              ? ""
              : scenario === "blank provider error"
                ? "   "
                : undefined,
        });
      } else {
        openProvider.mockResolvedValue({
          provider: {
            search: async () => {
              return {
                hits: [],
                ...(scenario === "refused"
                  ? { warning: reason }
                  : {
                      coverage: "complete",
                      ...(scenario === "information"
                        ? {
                            warning:
                              "No record matched every search word; retried with any non-stopword.",
                          }
                        : {}),
                    }),
              };
            },
            close: async () => {},
          },
        });
      }
      let output = "",
        diagnostics = "";
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output += String(chunk);
        return true;
      });
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        diagnostics += String(chunk);
        return true;
      });
      process.exitCode = undefined;
      try {
        const program = new Command().exitOverride();
        registerWikiCli(program, { config: vault.config, getAppConfig: () => cfg });
        await program.parseAsync(
          ["wiki", "search", "quartz", "--agent", "main", ...(json ? ["--json"] : [])],
          { from: "user" },
        );
        expect(output).toContain("Quartz");
        if (json) {
          expect(Array.isArray(JSON.parse(output))).toBe(true);
        }
        if (["refused", "open failure"].includes(scenario)) {
          expect(diagnostics).toContain(reason);
        } else if (
          ["no provider", "empty provider error", "blank provider error"].includes(scenario)
        ) {
          expect(diagnostics).toContain("Shared memory could not be searched");
          expect(diagnostics).toContain("--corpus wiki");
        } else {
          expect(diagnostics).not.toContain("No record matched");
          expect(diagnostics).not.toContain(reason);
        }
        expect(process.exitCode ?? 0).toBe(0);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
        process.exitCode = undefined;
      }
    }
  });
});

it.each([false, true])("redacts unavailable-provider diagnostics (json=%s)", async (json) => {
  const vault = await createVault({
    initialize: true,
    config: { search: { backend: "shared", corpus: "all" } },
  });
  const key = "sk-abcdefghijklmnopqrstuv";
  const bearer = "fixture-bearer-abcdefghijklmnopqrstuvwxyz";
  openProvider.mockResolvedValue({
    provider: null,
    error: `Shared backend unavailable. api_key=${key}; Authorization: Bearer ${bearer}`,
  });
  let diagnostics = "";
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    diagnostics += String(chunk);
    return true;
  });
  const program = new Command().exitOverride();
  registerWikiCli(program, {
    config: vault.config,
    getAppConfig: () => ({ agents: { ownership: "explicit", entries: { main: {} } } }),
  });
  await program.parseAsync(
    ["wiki", "search", "quartz", "--agent", "main", ...(json ? ["--json"] : [])],
    { from: "user" },
  );
  expect(diagnostics).toContain("Shared backend unavailable");
  expect(diagnostics).not.toContain(key);
  expect(diagnostics).not.toContain(bearer);
});

it.each(["caller", "context", "backend", "retired"] as const)(
  "keeps %s cancellation or retirement visible to the caller",
  async (source) => {
    const vault = await createVault({
      initialize: true,
      config: { search: { backend: "shared", corpus: "memory" } },
    });
    const controller = new AbortController();
    const reason =
      source === "backend"
        ? new DOMException("Synthetic cancelled search", "AbortError")
        : new Error("Synthetic caller no longer current");
    let current = true;
    const close = vi.fn(async () => {});
    openProvider.mockResolvedValue({
      provider: {
        search: async () => {
          if (source === "retired") {
            current = false;
          } else if (source !== "backend") {
            controller.abort(reason);
          }
          throw reason;
        },
        close,
      },
    });
    const onUnavailable = vi.fn();
    await expect(
      searchMemoryWiki({
        config: vault.config,
        appConfig: { agents: { ownership: "explicit", entries: { main: {} } } },
        query: "quartz",
        onUnavailable,
        ...(source === "caller" ? { signal: controller.signal } : {}),
        memoryContext: {
          authority: { kind: "host", operation: "wiki-test" },
          ...(source === "context" ? { signal: controller.signal } : {}),
          assertCurrent: () => {
            if (!current) {
              throw reason;
            }
          },
        },
      }),
    ).rejects.toThrow(reason);
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  },
);

it("keeps page reads and the agent tool unchanged after an unavailable provider lookup", async () => {
  const vault = await createVault({
    initialize: true,
    config: { search: { backend: "shared", corpus: "all" }, render: { createDashboards: false } },
  });
  await vault.page(
    "entities/quartz.md",
    { id: "quartz", title: "Quartz", type: "entity" },
    "# Quartz\n\nQuartz local note.\n",
  );
  const appConfig = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
  const reference = { providerId: "knowledge", id: "quartz-shared" };
  openProvider.mockRejectedValue(new Error("Synthetic provider lookup failed"));
  expect(
    await getMemoryWikiPage({
      config: vault.config,
      appConfig,
      lookup: memoryReferenceLookup(reference),
    }),
  ).toBeNull();
  const tool = createWikiSearchTool(vault.config, appConfig, { refreshSources: () => {} });
  const result = await tool.execute("wiki-fixture", { query: "quartz" });
  expect(result.details).toMatchObject({
    results: [expect.objectContaining({ corpus: "wiki", title: "Quartz" })],
  });
  openProvider.mockResolvedValue({
    provider: {
      search: async () => {
        throw new Error("Synthetic search failed");
      },
      close: async () => {},
    },
  });
  await expect(tool.execute("wiki-failed", { query: "quartz" })).rejects.toThrow(
    "Synthetic search failed",
  );
  openProvider.mockResolvedValue({
    provider: {
      get: async () => ({ status: "ok", reference, text: "Quartz shared body" }),
      search: async () => ({ hits: [] }),
      close: async () => {},
    },
  });
  expect(
    await getMemoryWikiPage({
      config: vault.config,
      appConfig,
      lookup: memoryReferenceLookup(reference),
    }),
  ).toMatchObject({ content: "Quartz shared body" });
});

it.each([false, true])(
  "preserves legacy-manager errors without a stdout result (json=%s)",
  async (json) => {
    const vault = await createVault({
      initialize: true,
      config: { search: { backend: "shared", corpus: "memory" } },
    });
    isNative.mockResolvedValue(false);
    for (const missingMethod of [false, true]) {
      openManager.mockResolvedValue({
        manager: missingMethod
          ? {}
          : {
              search: async () => {
                throw new Error("Synthetic legacy search failure");
              },
            },
      });
      let output = "";
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output += String(chunk);
        return true;
      });
      try {
        const program = new Command().exitOverride();
        registerWikiCli(program, {
          config: vault.config,
          getAppConfig: () => ({ agents: { ownership: "explicit", entries: { main: {} } } }),
        });
        await expect(
          program.parseAsync(
            ["wiki", "search", "quartz", "--agent", "main", ...(json ? ["--json"] : [])],
            { from: "user" },
          ),
        ).rejects.toThrow(
          missingMethod ? "does not implement search()" : "Synthetic legacy search failure",
        );
        expect(output).toBe("");
      } finally {
        stdout.mockRestore();
      }
    }
  },
);
