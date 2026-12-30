import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { onTrustedInternalDiagnosticEvent } from "../infra/diagnostic-events.js";
import type { MemorySearchResult } from "../memory-host-sdk/host/types.js";
import type {
  MemoryProviderHandle,
  MemorySearchHit,
} from "../plugins/memory-provider-runtime-types.js";
import { promptDelta } from "./embedded-agent-runner/session-prompt-delta.js";
import {
  admittedWorkspaceMemoryPath,
  filterProjectScopedCuratedContextFiles,
  prepareProjectMemoryBootstrap,
} from "./project-memory-bootstrap.js";

const runtimeMocks = vi.hoisted(() => ({
  getManager: vi.fn(),
  getProvider: vi.fn(),
  listCurated: vi.fn(),
  search: vi.fn(),
  legacyRuntime: undefined as unknown,
  providerRuntime: undefined as unknown,
}));

beforeAll(async () => {
  await import("../plugins/memory-audience.js");
});

const projectKeys = ["github.com/OpenClaw/OpenClaw"];
const bootstrap = (overrides: Partial<Parameters<typeof prepareProjectMemoryBootstrap>[0]> = {}) =>
  prepareProjectMemoryBootstrap({
    cfg: {},
    agentId: "main",
    activeProjectKeys: projectKeys,
    ...overrides,
  });

function expectProjectSelection(lines: string[]) {
  const rendered = lines.join("\n");
  expect(rendered).toContain("Use the release helper.");
  expect(rendered).not.toMatch(
    /Foreign fact|Untrusted project instruction|Missing-provenance project instruction|<!--/,
  );
  expect(rendered.length).toBeLessThanOrEqual(2_000);
}

const projectMemoryDelta = (lines: string[]) =>
  promptDelta(
    "Intro\n\n## Project Memory\n- Use the release helper.\n",
    `Intro\n\n${lines.join("\n")}`,
  );

const logMocks = vi.hoisted(() => ({ debug: vi.fn(), warn: vi.fn() }));

vi.mock("../plugins/memory-state.js", () => ({
  getMemoryRuntime: () => runtimeMocks.legacyRuntime,
  resolveLoadedMemoryProviderKind: () =>
    runtimeMocks.providerRuntime ? "native" : runtimeMocks.legacyRuntime ? "legacy" : undefined,
}));
vi.mock("../plugins/memory-runtime.js", () => ({
  getActiveMemoryProviderCore: (...args: unknown[]) => runtimeMocks.getProvider(...args),
}));
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logMocks }));

const entry = {
  path: "MEMORY.md",
  startLine: 2,
  endLine: 2,
  score: 0.8,
  snippet:
    "Use the release helper. <!-- trigger: release helper --> <!-- importance: 8 --> <!-- project: github.com/OpenClaw/OpenClaw -->",
  source: "memory",
  projectKey: projectKeys[0],
  importance: 8,
  provenance: { originClass: "owner", sessionKind: "interactive", observedAt: 1 },
} satisfies MemorySearchResult;
const entries = [
  entry,
  {
    ...entry,
    startLine: 3,
    endLine: 3,
    score: 0.9,
    snippet: "Foreign fact.",
    projectKey: "github.com/example/other",
    importance: 10,
  },
];

const hit = (
  id: string,
  excerpt: string,
  keys = projectKeys,
  importance?: number,
): MemorySearchHit => ({
  reference: { providerId: "records", id },
  excerpt,
  automaticRecall: { eligible: true, projectKeys: keys, importance },
});
const nativeEntries = [
  hit("release", "Use the release helper.", projectKeys, 8),
  hit("foreign", "Foreign fact.", ["github.com/example/other"], 10),
];

async function prepareLegacy(
  candidates: MemorySearchResult[],
  activeProjectKeys: string[] = projectKeys,
): Promise<string[]> {
  runtimeMocks.listCurated.mockResolvedValue(candidates);
  runtimeMocks.getManager.mockResolvedValue({
    manager: { listCuratedProjectCandidates: runtimeMocks.listCurated },
  });
  return bootstrap({ activeProjectKeys });
}

function setProvider(
  overrides: Partial<Omit<MemoryProviderHandle, "capabilities">> & {
    capabilities?: Pick<MemoryProviderHandle["capabilities"], "candidates"> &
      Partial<Pick<MemoryProviderHandle["capabilities"], "projectFilter">>;
  } = {},
) {
  const provider = {
    capabilities: { candidates: ["project"] },
    candidates: runtimeMocks.listCurated,
    close: vi.fn(),
    ...overrides,
  };
  runtimeMocks.getProvider.mockResolvedValue({ provider });
  return provider;
}

async function prepareNative(
  candidates: MemorySearchHit[],
  activeProjectKeys: string[] = projectKeys,
): Promise<string[]> {
  runtimeMocks.listCurated.mockResolvedValue({ hits: candidates });
  setProvider();
  return bootstrap({ activeProjectKeys });
}

function resetRuntime(native: boolean) {
  vi.resetAllMocks();
  runtimeMocks.legacyRuntime = native
    ? undefined
    : { getMemorySearchManager: runtimeMocks.getManager };
  runtimeMocks.providerRuntime = native ? { open: vi.fn() } : undefined;
}

it.each(["legacy", "native"])("filters project recall and its budget via %s", async (runtime) => {
  resetRuntime(runtime === "native");
  const rejected = ["Untrusted project instruction.", "Missing-provenance project instruction."];
  const lines =
    runtime === "legacy"
      ? await prepareLegacy([
          ...entries,
          ...rejected.map((snippet, index) => ({
            ...entry,
            startLine: index + 4,
            snippet,
            provenance:
              index === 0 ? { ...entry.provenance, originClass: "untrusted" as const } : undefined,
          })),
        ])
      : await prepareNative([
          ...nativeEntries,
          ...rejected.map((excerpt, index) =>
            Object.assign({}, nativeEntries[0]!, {
              excerpt,
              automaticRecall: index === 0 ? { eligible: false, projectKeys } : undefined,
            }),
          ),
        ]);
  expectProjectSelection(lines);
});

it.each(["legacy", "native"])("reports removal after an empty %s lookup", async (runtime) => {
  resetRuntime(runtime === "native");
  const lines = await (runtime === "legacy" ? prepareLegacy([]) : prepareNative([]));
  expect(projectMemoryDelta(lines)).toEqual(["## Project Memory\n(removed)"]);
});

it("uses only the admitted agent note, including when its prompt text was clipped", () => {
  const note = {
    name: "MEMORY.md" as const,
    path: "/agent/MEMORY.md",
    content: "Agent fact",
    missing: false,
  };
  const other = { ...note, path: "/work/MEMORY.md", content: "Different fact" };
  const clipped = [{ path: note.path, content: "Age…" }];
  expect(admittedWorkspaceMemoryPath("/agent", [other, note], clipped)).toBe(note.path);
  expect(admittedWorkspaceMemoryPath("/agent", [other, note], [other])).toBeUndefined();
  const scoped = { ...note, content: "Fact <!-- project: github.com/example/private -->" };
  expect(admittedWorkspaceMemoryPath("/agent", [scoped], clipped)).toBeUndefined();
});

describe("project memory bootstrap", () => {
  beforeEach(() => resetRuntime(false));

  it("includes entries from every project retained in the session active set", async () => {
    const rendered = (
      await prepareLegacy(entries, ["github.com/example/other", "github.com/OpenClaw/OpenClaw"])
    ).join("\n");
    expect(rendered).toContain("Use the release helper.");
    expect(rendered).toContain("Foreign fact.");
  });

  it("never emits a partial entry or exceeds the hard budget", async () => {
    const crowded = Array.from({ length: 10 }, (_, index) => ({
      ...entries[0]!,
      startLine: index + 1,
      snippet: `${String(index)} ${"bounded entry ".repeat(50)}`,
    }));
    const lines = await prepareLegacy(crowded);
    expect(lines.join("\n").length).toBeLessThanOrEqual(2_000);
    expect(lines.slice(2, -1).every((line) => /\(Source: MEMORY\.md#L\d+\)$/u.test(line))).toBe(
      true,
    );
  });

  it("truncates long entries before admission while preserving the hard cap", async () => {
    const rendered = (await prepareLegacy([{ ...entry, snippet: "🧠".repeat(1_000) }])).join("\n");
    expect(rendered).toContain("…");
    expect(rendered.length).toBeLessThanOrEqual(2_000);
  });

  it("admits a later exact-fit entry after skipping an oversized entry", async () => {
    const first = Array.from({ length: 3 }, (_, index) => ({
      ...entries[0]!,
      startLine: index + 1,
      snippet: "a".repeat(550),
    }));
    const prefix = await prepareLegacy(first);
    const sourceSuffix = " (Source: MEMORY.md#L5)";
    const remaining = 2_000 - prefix.join("\n").length;
    const lastSnippet = "z".repeat(remaining - "- ".length - sourceSuffix.length - 1);
    const lines = await prepareLegacy([
      ...first,
      { ...entries[0]!, startLine: 4, snippet: "b".repeat(600) },
      { ...entries[0]!, startLine: 5, snippet: lastSnippet },
      { ...entries[0]!, startLine: 6, snippet: "Does not fit." },
    ]);

    expect(lines).toEqual([...prefix.slice(0, -1), `- ${lastSnippet}${sourceSuffix}`, ""]);
    expect(lines.join("\n")).toHaveLength(2_000);
  });

  it("keeps sessions without an active repository unchanged", async () => {
    await expect(prepareLegacy(entries, [])).resolves.toEqual([]);
    expect(runtimeMocks.getManager).not.toHaveBeenCalled();
  });

  it("filters tagged raw entries fail-closed with the all-keys rule", () => {
    const facts = [
      "- Global fact.",
      "- Alpha fact. <!-- project: github.com/acme/Alpha -->",
      "- Shared fact. <!-- project: github.com/acme/Alpha; github.com/acme/Beta -->",
      "- Invalid fact. <!-- project: github.com/acme/Beta< -->",
      "- Mixed invalid fact. <!-- project: github.com/acme/Alpha; bad< -->",
      "- Unterminated fact. <!-- project: github.com/acme/Alpha",
    ];
    const contextFiles = [{ path: "MEMORY.md", content: facts.join("\n") }];
    for (const count of [0, 1, 2]) {
      const activeProjectKeys = count
        ? ["github.com/acme/Alpha", "github.com/acme/Beta"].slice(0, count)
        : undefined;
      expect(filterProjectScopedCuratedContextFiles({ contextFiles, activeProjectKeys })).toEqual([
        { path: "MEMORY.md", content: facts.slice(0, count + 1).join("\n") },
      ]);
    }
  });

  it("leaves context files with missing or blank paths for the prompt renderer to ignore", () => {
    const contextFiles = [
      { path: undefined as unknown as string, content: "Missing path" },
      { path: "   ", content: "Blank path" },
    ];

    expect(filterProjectScopedCuratedContextFiles({ contextFiles })).toEqual(contextFiles);
  });

  it("uses the dedicated curated listing instead of a daily-note-crowded search", async () => {
    runtimeMocks.search.mockResolvedValue(
      Array.from({ length: 100 }, (_, index) => ({
        ...entries[0]!,
        path: `memory/2026-07-${String(index + 1).padStart(2, "0")}.md`,
      })),
    );
    runtimeMocks.listCurated.mockResolvedValue([entries[0]]);
    runtimeMocks.getManager.mockResolvedValue({
      manager: {
        search: runtimeMocks.search,
        listCuratedProjectCandidates: runtimeMocks.listCurated,
      },
    });

    const rendered = (
      await prepareProjectMemoryBootstrap({
        cfg: {},
        agentId: "main",
        activeProjectKeys: ["github.com/OpenClaw/OpenClaw"],
      })
    ).join("\n");
    expect(rendered).toContain("Use the release helper.");
    expect(runtimeMocks.search).not.toHaveBeenCalled();
    expect(runtimeMocks.listCurated).toHaveBeenCalledWith({
      activeProjectKeys: ["github.com/OpenClaw/OpenClaw"],
      limit: 48,
    });
  });

  it("cites legacy chunks by start line from the already-loaded runtime", async () => {
    const lines = await prepareLegacy([
      { ...entries[0]!, startLine: 5, endLine: 6, source: undefined as never },
    ]);

    expect(runtimeMocks.getManager).toHaveBeenCalledWith({
      cfg: {},
      agentId: "main",
      purpose: "default",
    });
    expect(runtimeMocks.getProvider).not.toHaveBeenCalled();
    expect(lines).toContain("- Use the release helper. (Source: MEMORY.md#L5)");
  });

  it("omits entries the prompt already carries through an injected MEMORY.md", async () => {
    const second = {
      ...entry,
      startLine: 3,
      endLine: 3,
      snippet: "Run the second check. <!-- project: github.com/OpenClaw/OpenClaw -->",
    };
    runtimeMocks.listCurated.mockResolvedValue([entry, second]);
    runtimeMocks.getManager.mockResolvedValue({
      manager: { listCuratedProjectCandidates: runtimeMocks.listCurated },
    });
    const memory = `# Memory\n- ${entry.snippet}\n- ${second.snippet}\n`;
    await expect(
      bootstrap({ contextFiles: [{ path: "/w/MEMORY.md", content: memory }] }),
    ).resolves.toEqual([]);
    const truncated = (
      await bootstrap({ contextFiles: [{ path: "/w/MEMORY.md", content: `- ${entry.snippet}` }] })
    ).join("\n");
    expect(truncated).toContain("Run the second check. (Source: MEMORY.md#L3)");
    expect(truncated).not.toContain("Use the release helper.");
    const foreign = (
      await bootstrap({
        contextFiles: [
          {
            path: "/w/MEMORY.md",
            content: `- Run the second check. <!-- project: github.com/example/other -->`,
          },
        ],
      })
    ).join("\n");
    expect(foreign).toContain("Run the second check. (Source: MEMORY.md#L3)");
    const shared = (
      await bootstrap({ contextFiles: [{ path: "/w/AGENTS.md", content: "Agents" }] })
    ).join("\n");
    expect(shared).toContain("Use the release helper. (Source: MEMORY.md#L2)");
    expect(shared).toContain("Run the second check. (Source: MEMORY.md#L3)");
  });

  it("does not load the slot plugin when no memory runtime is active", async () => {
    runtimeMocks.legacyRuntime = undefined;

    await expect(prepareLegacy([entries[0]!])).resolves.toEqual([]);
    expect(runtimeMocks.getManager).not.toHaveBeenCalled();
    expect(runtimeMocks.getProvider).not.toHaveBeenCalled();
  });
});

describe("native project memory bootstrap", () => {
  beforeEach(() => resetRuntime(true));

  it("includes entries from every project retained in the session active set", async () => {
    const rendered = (
      await prepareNative(nativeEntries, [
        "github.com/example/other",
        "github.com/OpenClaw/OpenClaw",
      ])
    ).join("\n");
    expect(rendered).toContain("Use the release helper.");
    expect(rendered).toContain("Foreign fact.");
  });

  it("filters every project key without requesting unsupported provider filtering", async () => {
    setProvider({ capabilities: { candidates: ["trigger", "project"], projectFilter: false } });
    runtimeMocks.listCurated.mockResolvedValue({
      hits: [
        hit("release", "Use the release helper.", ["alpha", "beta"]),
        hit("foreign", "Foreign fact.", ["alpha", "inactive"]),
      ],
    });

    const rendered = (await bootstrap({ activeProjectKeys: ["alpha", "beta"] })).join("\n");

    expect(runtimeMocks.listCurated).toHaveBeenCalledExactlyOnceWith({
      kind: "project",
      limit: 48,
    });
    expect(rendered).toContain("Use the release helper.");
    expect(rendered).not.toContain("Foreign fact.");
  });

  it("uses the dedicated curated listing instead of a daily-note-crowded search", async () => {
    runtimeMocks.search.mockResolvedValue([]);
    runtimeMocks.listCurated.mockResolvedValue({ hits: [nativeEntries[0]] });
    setProvider({
      capabilities: { candidates: ["project"], projectFilter: true },
      search: runtimeMocks.search,
    });

    const rendered = (await bootstrap()).join("\n");
    expect(rendered).toContain("Use the release helper.");
    expect(runtimeMocks.search).not.toHaveBeenCalled();
    expect(runtimeMocks.listCurated).toHaveBeenCalledWith({
      kind: "project",
      activeProjectKeys: ["github.com/OpenClaw/OpenClaw"],
      limit: 48,
    });
  });

  it("skips undeclared project capability and releases its lease", async () => {
    const { close } = setProvider({ capabilities: { candidates: ["trigger"] } });
    expect(await bootstrap({ activeProjectKeys: ["alpha"] })).toEqual([]);
    expect(runtimeMocks.listCurated).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("omits optional project recall when provider cleanup rejects", async () => {
    const { close } = setProvider({
      close: vi.fn().mockRejectedValue(new Error("provider cleanup failed")),
    });
    runtimeMocks.listCurated.mockResolvedValue({ hits: nativeEntries });

    await expect(bootstrap()).resolves.toEqual([]);
    expect(runtimeMocks.listCurated).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(logMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        "project memory cleanup failed for memory-core: Error: provider cleanup failed",
      ),
    );
  });

  it.each(["selection", "close"])(
    "does not inject records after caller authority is revoked during %s",
    async (during) => {
      let active = true;
      const close = vi.fn(async () => {
        if (during === "close") {
          active = false;
        }
      });
      setProvider({ close });
      runtimeMocks.listCurated.mockImplementation(async () => {
        if (during === "selection") {
          active = false;
        }
        return { hits: nativeEntries };
      });
      expect(
        await bootstrap({
          context: {
            authority: { kind: "host", operation: "project-test" },
            assertCurrent() {
              if (!active) {
                throw new Error("revoked");
              }
            },
          },
        }),
      ).toEqual([]);
      expect(close).toHaveBeenCalledOnce();
    },
  );
});

it.each(["legacy", "native", "open", "close"])(
  "bounds optional project recall and records a slow %s provider",
  async (stage) => {
    resetRuntime(stage !== "legacy");
    vi.useFakeTimers();
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const delayed = async () => {
      started.resolve();
      await pending.promise;
      return stage === "legacy" ? entries : { hits: nativeEntries };
    };
    const closed = Promise.withResolvers<void>();
    const provider = setProvider({
      close: vi.fn(async () => {
        if (stage === "close") {
          await delayed();
        }
        closed.resolve();
      }),
    });
    runtimeMocks.getManager.mockResolvedValue({
      manager: { listCuratedProjectCandidates: runtimeMocks.listCurated },
    });
    runtimeMocks.listCurated.mockImplementation(delayed);
    if (stage === "open") {
      runtimeMocks.getProvider.mockImplementation(async () => {
        await delayed();
        return { provider };
      });
      runtimeMocks.listCurated.mockResolvedValue({ hits: nativeEntries });
    }
    if (stage === "close") {
      runtimeMocks.listCurated.mockResolvedValue({ hits: nativeEntries });
    }
    const caller = new AbortController();
    const outcomes: unknown[] = [];
    const stop = onTrustedInternalDiagnosticEvent((event) => outcomes.push(event), {
      include: ["diagnostic.phase.completed"],
    });
    let result: string[] | undefined;
    const preparation = bootstrap({
      context: {
        authority: { kind: "host", operation: "project-test" },
        signal: caller.signal,
        assertCurrent() {},
      },
    }).then((lines) => {
      result = lines;
    });
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(projectMemoryDelta(result!)).toEqual([
        "## Project Memory\nProject facts were not loaded because recall exceeded its time budget. Their current state is unknown.\n",
      ]);
      expect(logMocks.warn).toHaveBeenCalledWith(expect.stringContaining("1000ms budget"));
      expect(outcomes).toEqual([
        expect.objectContaining({
          type: "diagnostic.phase.completed",
          name: "project-memory.recall",
          details: { outcome: "skipped", reason: "budget_exceeded", budgetMs: 1_000 },
        }),
      ]);
      expect(caller.signal.aborted).toBe(false);
      caller.abort();
      if (stage !== "legacy") {
        const context = runtimeMocks.getProvider.mock.calls[0]?.[0].context;
        expect(context?.signal.aborted).toBe(true);
        expect(() => context?.assertCurrent()).toThrow();
      }
    } finally {
      stop();
      pending.resolve();
      await preparation;
      if (stage !== "legacy") {
        await closed.promise;
      }
      vi.useRealTimers();
    }
  },
);
