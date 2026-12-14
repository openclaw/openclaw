import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { RequestScopedSubagentRuntimeError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { listMemoryArtifactProvenance } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { MEMORY_DREAMING_SYSTEM_EVENT_TEXT } from "openclaw/plugin-sdk/memory-core-host-status";
import { readMemoryHostEventRecords } from "openclaw/plugin-sdk/memory-host-events";
import type { OpenClawPluginServiceContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import {
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  disposePluginRegistryInstances,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readMemoryCoreDreamingRuns } from "../dreaming-status-api.js";
import { appendNarrativeEntry } from "./dreaming-dreams-file.js";
import type { DreamingCompletion } from "./dreaming-narrative.js";
import { registerShortTermPromotionDreaming } from "./dreaming.js";
import { recordMemoryEntryOrigins } from "./memory-entry-origins.js";
import { forgetMemoryEntries } from "./memory-forget.js";
import * as memoryWorkspaceFiles from "./memory-workspace-files.js";
import { readShortTermRecallEntries, recordShortTermRecalls } from "./short-term-promotion.js";
import {
  configureMemoryCoreDreamingStateForTests,
  createMemoryCoreTestHarness,
  shortTermTestState,
} from "./test-helpers.js";

vi.mock("openclaw/plugin-sdk/memory-core-host-runtime-core", { spy: true });

const { createTempWorkspace } = createMemoryCoreTestHarness();
const backgroundOwners = new Set<ReturnType<typeof createPluginRegistry>>();
const NOW_MS = Date.parse("2026-04-05T10:00:00.000Z");
const DAY = "2026-04-05";
const FRAGMENT = "Move archive backups to encrypted cold storage.";
const LASTING = "Memories that crystallized into something lasting";
type CompletionInput = Parameters<DreamingCompletion["complete"]>[0];
type BeforeReply = (
  event: { cleanedBody: string },
  context: {
    trigger: string;
    agentId: string;
    workspaceDir: string;
    sessionKey: string;
  },
) => Promise<unknown>;

const logText = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.flat().join("\n");
const expectHandled = (result: unknown, status = "processed") =>
  expect(result).toEqual({ handled: true, reason: `memory-core: short-term dreaming ${status}` });

afterEach(async () => {
  await Promise.all(
    [...backgroundOwners].map(async (owner) => {
      const result = await disposePluginRegistryInstances(owner.registry);
      expect(result.failures).toEqual([]);
    }),
  );
  backgroundOwners.clear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

async function createSweep(
  options: {
    promote?: boolean;
    empty?: boolean;
    narrativeError?: Error;
    consolidationText?: string;
    failDeepReport?: boolean;
    failRemReport?: boolean;
    narrativeGate?: Promise<void>;
    timeoutSeconds?: number | null;
    managedBackground?: boolean;
    remLookbackDays?: number;
    inline?: boolean;
    limit?: number;
  } = {},
) {
  const workspaceDir = await createTempWorkspace("sweep-narrative-");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, ".state"));
  clearRuntimeConfigSnapshot();
  await configureMemoryCoreDreamingStateForTests();
  vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
  vi.mocked(listMemoryArtifactProvenance).mockResolvedValue([]);
  await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
  if (!options.empty) {
    await fs.writeFile(
      path.join(workspaceDir, "memory", `${DAY}.md`),
      `# ${DAY}\n\n- ${FRAGMENT}\n`,
    );
  }
  if (options.failDeepReport || options.failRemReport) {
    await fs.mkdir(path.join(workspaceDir, "memory", "dreaming"), { recursive: true });
    const phase = options.failRemReport ? "rem" : "deep";
    await fs.writeFile(path.join(workspaceDir, "memory", "dreaming", phase), "not a directory");
  }
  const phase = (model: string) => ({ execution: { model }, limit: options.limit ?? 10 });
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        workspace: workspaceDir,
        ...(options.timeoutSeconds === null
          ? {}
          : { timeoutSeconds: options.timeoutSeconds ?? 180 }),
      },
      entries: { main: { workspace: workspaceDir } },
    },
    plugins: {
      entries: {
        "memory-core": {
          config: {
            dreaming: {
              enabled: true,
              timezone: "UTC",
              storage: {
                mode: options.inline ? "inline" : "separate",
                separateReports: !options.inline,
              },
              phases: {
                light: {
                  ...phase("anthropic/claude-haiku-4-5"),
                  enabled: true,
                  lookbackDays: 2,
                },
                rem: {
                  ...phase("xai/grok-4.1-fast"),
                  enabled: true,
                  lookbackDays: options.remLookbackDays ?? 2,
                  minPatternStrength: 0,
                },
                deep: {
                  ...phase("openai/gpt-5.4"),
                  minScore: options.promote ? 0 : 1,
                  minRecallCount: options.promote ? 0 : 100,
                  minUniqueQueries: 0,
                },
              },
            },
          },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  const narratives: CompletionInput[] = [];
  const consolidations: CompletionInput[] = [];
  const complete = vi.fn(async (input: CompletionInput) => {
    if (!input.extraSystemPrompt?.includes("You are keeping a dream diary")) {
      consolidations.push(input);
      return { text: options.consolidationText ?? "" };
    }
    narratives.push(input);
    await options.narrativeGate;
    if (options.narrativeError) {
      throw options.narrativeError;
    }
    return { text: `The archive glowed softly, entry ${narratives.length}.` };
  });

  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const unexpectedSessionCall = vi.fn(async () => {
    throw new Error("Unexpected session-based subagent call");
  });
  const on = vi.fn();
  const registerService =
    vi.fn<Parameters<typeof registerShortTermPromotionDreaming>[0]["registerService"]>();
  const baseApi = createTestPluginApi({ config, logger, pluginConfig: {} });
  if (options.managedBackground) {
    const owner = createPluginRegistry({
      logger,
      runtime: createPluginRuntimeMock(),
      activateGlobalSideEffects: false,
    });
    const record = createPluginRecord({ id: "memory-core" });
    owner.registry.plugins.push(record);
    baseApi.lifecycle = owner.createApi(record, { config }).lifecycle;
    backgroundOwners.add(owner);
    await baseApi.lifecycle.runInBackgroundContext!(() =>
      configureMemoryCoreDreamingStateForTests(),
    );
  }
  const agent = createPluginRuntimeMock().agent;
  const resolveTimeout = vi.mocked(agent.resolveAgentTimeoutMs).mockReturnValue(180_000);
  registerShortTermPromotionDreaming({
    ...baseApi,
    runtime: {
      ...baseApi.runtime,
      agent,
      subagent: {
        complete,
        forkSession: unexpectedSessionCall,
        runForkedTurn: unexpectedSessionCall,
        run: unexpectedSessionCall,
        waitForRun: unexpectedSessionCall,
        getSessionMessages: unexpectedSessionCall,
        deleteSession: unexpectedSessionCall,
      },
    },
    on,
    registerService,
  });
  const registration = on.mock.calls.find(([name]) => name === "before_agent_reply");
  if (!registration) {
    throw new Error("dreaming trigger hook was not registered");
  }
  const beforeReply = registration[1] as BeforeReply;
  const run = async (
    trigger: "heartbeat" | "cron" = "heartbeat",
    reportProgress?: (detail?: string) => void,
  ) => {
    const sessionKey = "agent:main:main";
    return await beforeReply(
      { cleanedBody: MEMORY_DREAMING_SYSTEM_EVENT_TEXT },
      {
        trigger,
        agentId: "main",
        workspaceDir,
        sessionKey,
        ...(reportProgress ? { reportProgress } : {}),
      },
    );
  };
  const readDreams = () =>
    fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return "";
      }
      throw error;
    });
  const service = registerService.mock.calls.find(
    ([entry]) => entry.id === "memory-core-dreaming",
  )?.[0];
  if (!service?.stop || service.apiVersion !== 2) {
    throw new Error("dreaming service lifecycle was not registered");
  }
  const serviceContext = {
    config,
    workspaceDir,
    stateDir: path.join(workspaceDir, ".state"),
    logger,
    scheduler: createTestPluginServiceScheduler(),
  } satisfies OpenClawPluginServiceContext;
  return {
    workspaceDir,
    config,
    narratives,
    consolidations,
    resolveTimeout,
    logger,
    run,
    readDreams,
    service,
    serviceContext,
    readReport: (phaseName: string) =>
      fs.readFile(path.join(workspaceDir, "memory", "dreaming", phaseName, `${DAY}.md`), "utf8"),
  };
}

function expectNarrative(sweep: Awaited<ReturnType<typeof createSweep>>, model?: string) {
  expect(sweep.narratives).toHaveLength(1);
  const input = sweep.narratives[0];
  expect(input?.message).toContain(FRAGMENT);
  if (model) {
    expect(input?.model).toBe(model);
  }
  return input;
}

function diaryEntryCount(dreams: string): number {
  const diary =
    dreams
      .split("<!-- openclaw:dreaming:diary:start -->")[1]
      ?.split("<!-- openclaw:dreaming:diary:end -->")[0] ?? "";
  return diary.match(/\n---\n/g)?.length ?? 0;
}

describe("dreaming sweep diary publication", () => {
  it("retains the bounded consolidation timeout when agents.defaults.timeoutSeconds is absent", async () => {
    const sweep = await createSweep({ promote: true, timeoutSeconds: null });

    expectHandled(await sweep.run());
    const narrative = expectNarrative(sweep, "openai/gpt-5.4");
    expect(narrative).toMatchObject({ timeoutMs: 180_000 });
    expect(sweep.consolidations).toHaveLength(1);
    expect(sweep.consolidations[0]).toMatchObject({ timeoutMs: 60_000 });
  });

  it.each([false, true])(
    "publishes one entry for Light/REM with deep promotion=%s",
    async (promote) => {
      const sweep = await createSweep({ promote });
      const previousEntry = "The cobalt archive opened quietly yesterday.";
      if (!promote) {
        await appendNarrativeEntry({
          workspaceDir: sweep.workspaceDir,
          narrative: previousEntry,
          nowMs: NOW_MS - 60_000,
          timezone: "UTC",
        });
      }
      expectHandled(await sweep.run());
      const narrative = expectNarrative(sweep, promote ? "openai/gpt-5.4" : "xai/grok-4.1-fast");
      expect(narrative).toMatchObject({ agentId: "main", timeoutMs: 180_000 });
      if (promote) {
        expect(sweep.consolidations).toHaveLength(1);
        expect(sweep.consolidations[0]).toMatchObject({ timeoutMs: 180_000 });
      } else {
        expect(sweep.consolidations).toHaveLength(0);
      }
      expect(sweep.resolveTimeout).toHaveBeenCalledWith({ cfg: sweep.config });
      expect(narrative?.message).toContain(`Current sweep: ${DAY}`);
      if (!promote) {
        expect(narrative?.message).toContain(previousEntry);
      }
      const dreams = await sweep.readDreams();
      expect(diaryEntryCount(dreams)).toBe(promote ? 1 : 2);
      expect(dreams).toContain("The archive glowed softly, entry 1.");
      expect(await sweep.readReport("light")).toContain(FRAGMENT);
      expect(await sweep.readReport("rem")).toContain("Theme:");
      const signals = await shortTermTestState.readPhaseSignalStore(
        sweep.workspaceDir,
        new Date(NOW_MS).toISOString(),
      );
      expect(Object.values(signals.entries)).toEqual([
        expect.objectContaining({
          lightHits: 1,
          lastRemConsideredAt: new Date(NOW_MS).toISOString(),
        }),
      ]);
      if (promote) {
        expect(narrative?.message).toContain(LASTING);
        expect(await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8")).toContain(
          FRAGMENT,
        );
        expect(await sweep.readReport("deep")).toContain("Promoted 1 candidate(s)");
      } else {
        expect(narrative?.message).not.toContain(LASTING);
      }
    },
  );

  it.each([
    { label: "completion fails", error: new Error("synthetic completion failure") },
    { label: "completion is request-scoped", error: new RequestScopedSubagentRuntimeError() },
  ])("writes one generic fallback when $label", async ({ error }) => {
    const sweep = await createSweep({ narrativeError: error });
    expectHandled(await sweep.run(), "degraded");
    expect(sweep.narratives).toHaveLength(1);
    const dreams = await sweep.readDreams();
    expect(diaryEntryCount(dreams)).toBe(1);
    expect(dreams).toContain("A memory trace surfaced, but details were unavailable in this run.");
    expect(dreams).not.toContain(FRAGMENT);
    expect(logText(sweep.logger.warn)).toContain("failed=0, degraded=1, narrativesPending=0");
  });

  async function recall(
    workspaceDir: string,
    source: string,
    snippet: string,
    line = 1,
    nowMs = NOW_MS,
  ) {
    await recordShortTermRecalls({
      workspaceDir,
      query: snippet,
      nowMs,
      results: [
        { path: source, startLine: line, endLine: line, score: 0.9, snippet, source: "memory" },
      ],
    });
  }

  it.each(["deploy on Friday.", "Do not deploy on Friday."])(
    "does not substitute %s for a cached match inside a dreaming block",
    async (outside) => {
      const sweep = await createSweep({ promote: true });
      const source = "2026-03-01.md";
      const cached = "Do not deploy on Friday.";
      const lines = [
        "<!-- openclaw:dreaming:light:start -->",
        cached,
        "<!-- openclaw:dreaming:light:end -->",
        outside,
      ];
      await fs.writeFile(path.join(sweep.workspaceDir, source), lines.join("\n"));
      await recall(sweep.workspaceDir, source, cached, 2);
      await sweep.run();
      const memory = await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8");
      expect(memory).toContain(FRAGMENT);
      expect(memory).not.toContain("deploy on Friday.");
      for (const phase of ["light", "rem"]) {
        expect(await sweep.readReport(phase)).not.toContain(`${source}:2-2`);
      }
    },
  );

  it("retains a healthy primary recall moved outside a managed block", async () => {
    const sweep = await createSweep({ empty: true });
    const source = "memory/2026-03-01.md";
    const snippet = "Do not deploy on Friday.";
    const file = path.join(sweep.workspaceDir, source);
    await fs.writeFile(file, `# March archive\n${snippet}\n`);
    await recall(sweep.workspaceDir, source, snippet, 2);
    await fs.writeFile(
      file,
      [
        "# March archive",
        "<!-- openclaw:dreaming:light:start -->",
        "Prior generated note.",
        "<!-- openclaw:dreaming:light:end -->",
        snippet,
      ].join("\n"),
    );
    expectHandled(await sweep.run());
    for (const phase of ["light", "rem"]) {
      const report = await sweep.readReport(phase);
      expect(report).toContain(snippet);
      expect(report).not.toContain(`${source}:2-2`);
    }
  });

  it.each(["healthy", "recovered"])(
    "keeps %s source identity during accepted consolidation",
    async (kind) => {
      const name = "2026-03-01.md";
      const key = `memory:${name}:1:1`;
      const snippet = "Keep the archive contract in the team vault.";
      const sweep = await createSweep({
        empty: true,
        promote: true,
        consolidationText: JSON.stringify({
          operations: [{ candidateKey: key, action: "added", priorEntries: [] }],
        }),
      });
      const primary = path.join(sweep.workspaceDir, name);
      await fs.writeFile(
        path.join(sweep.workspaceDir, "MEMORY.md"),
        "# Memory\n\n- Keep the project contact sheet in the binder.\n",
      );
      await fs.writeFile(primary, snippet);
      await fs.writeFile(path.join(sweep.workspaceDir, "memory", name), snippet);
      await recordShortTermRecalls({
        workspaceDir: sweep.workspaceDir,
        query: snippet,
        nowMs: NOW_MS,
        results: [
          {
            path: name,
            startLine: 1,
            endLine: 1,
            score: 0.98,
            snippet,
            source: "memory",
            provenance: { originClass: "owner", sessionKind: "interactive", observedAt: NOW_MS },
          },
        ],
      });
      if (kind === "recovered") {
        await fs.writeFile(primary, Buffer.of(0x93));
      } else {
        await fs.unlink(primary);
      }
      expectHandled(await sweep.run());
      const memory = await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8");
      expect(memory).toContain(`Source: ${kind === "recovered" ? "memory/" : ""}${name}#L1-L1`);
      expect(logText(sweep.logger.warn)).not.toContain("append-only fallback");
      const saved = await shortTermTestState.readRecallStore(
        sweep.workspaceDir,
        new Date(NOW_MS).toISOString(),
      );
      expect(saved.entries[key]).toMatchObject({
        path: name,
        startLine: 1,
        endLine: 1,
        snippet,
        promotedAt: expect.any(String),
      });
    },
  );

  it("keeps healthy promotion when a malformed inline note cannot get a separate report", async () => {
    const sweep = await createSweep({ promote: true, inline: true, empty: true });
    const dir = path.join(sweep.workspaceDir, "memory");
    const bad = path.join(dir, `${DAY}.md`);
    const bytes = Buffer.of(0x93);
    await fs.writeFile(bad, bytes);
    await fs.writeFile(path.join(dir, "2026-04-04.md"), `- ${FRAGMENT}\n`);
    await fs.mkdir(path.join(dir, "dreaming"));
    await fs.writeFile(path.join(dir, "dreaming", "light"), "not a directory");
    expectHandled(await sweep.run());
    expect(await fs.readFile(bad)).toEqual(bytes);
    expect(await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8")).toContain(
      FRAGMENT,
    );
    const events = await readMemoryHostEventRecords({
      workspaceDir: sweep.workspaceDir,
      type: "memory.dream.completed",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        phase: "light",
        outcome: "failed",
        error: expect.stringContaining("ENOTDIR"),
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ phase: "deep", outcome: "completed" }));
    expect(
      events.filter((event) => event.type === "memory.dream.completed" && event.phase === "light"),
    ).toHaveLength(1);
    expect(logText(sweep.logger.warn)).toContain("failed=1");
    const [last] = await readMemoryCoreDreamingRuns({
      workspaceDir: sweep.workspaceDir,
      dreamingEnabled: true,
      cronEnabled: false,
      readCronJobs: async () => [],
    });
    expect(last).toContain("(light, failed)");
  });

  it("keeps the bounded recall from an unchanged long note", async () => {
    const sweep = await createSweep({ empty: true });
    const text = `Keep the archived schedule: ${"x".repeat(320)}`;
    await fs.writeFile(path.join(sweep.workspaceDir, "memory", `${DAY}.md`), `- ${text}\n`);
    expectHandled(await sweep.run());
    expect(await sweep.readReport("light")).toContain(text.slice(0, 280));
    expect(await sweep.readReport("rem")).toContain(`memory/${DAY}.md`);
  });

  it.each([
    "matching",
    "unrelated",
    "invalid range",
    "looping alias",
    "healthy list",
    "healthy moved",
    "recovered list",
    "recovered moved",
    "fenced matching",
    "fenced unrelated",
  ])("checks a %s legacy fallback", async (kind) => {
    const sweep = await createSweep();
    const source = "2026-03-01.md";
    const snippet = "Do not deploy on Friday.";
    const primary = path.join(sweep.workspaceDir, source);
    if (kind === "looping alias") {
      await fs.symlink(source, primary, "file");
    } else if (kind.startsWith("fenced ")) {
      await fs.writeFile(
        primary,
        [
          "<!-- openclaw:dreaming:light:start -->",
          snippet,
          "<!-- openclaw:dreaming:light:end -->",
          "deploy on Friday.",
        ].join("\n"),
      );
    } else if (!kind.startsWith("healthy ")) {
      await fs.writeFile(primary, Buffer.of(0x93));
    }
    await fs.writeFile(
      path.join(sweep.workspaceDir, "memory", source),
      kind.endsWith("unrelated")
        ? "deploy on Friday."
        : kind.endsWith("list")
          ? `- ${snippet}`
          : kind.endsWith("moved")
            ? `\n${snippet}`
            : snippet,
    );
    await recall(sweep.workspaceDir, source, snippet);
    if (kind === "invalid range") {
      const store = await shortTermTestState.readRecallStore(
        sweep.workspaceDir,
        new Date(NOW_MS).toISOString(),
      );
      for (const entry of Object.values(store.entries)) {
        entry.startLine = 0;
      }
      await shortTermTestState.writeRawRecallStore(sweep.workspaceDir, store);
    }
    const result = await sweep.run();
    for (const phase of ["light", "rem"]) {
      const report = await sweep.readReport(phase);
      expect(report.includes(`memory/${source}:`)).toBe(
        kind === "matching" ||
          kind === "looping alias" ||
          kind.startsWith("recovered ") ||
          kind === "fenced matching",
      );
      if (kind.endsWith("unrelated")) {
        expect(report).not.toContain(snippet);
      }
      if (kind === "recovered moved") {
        const citation = report.split("memory/" + source + ":")[1]?.match(/^(\d+)-(\d+)/);
        const lines = (
          await fs.readFile(path.join(sweep.workspaceDir, "memory", source), "utf8")
        ).split("\n");
        expect(
          lines
            .slice(Number(citation?.[1]) - 1, Number(citation?.[2]))
            .join(" ")
            .trim(),
        ).toBe(snippet);
      }
      if (kind.startsWith("healthy ")) {
        expect(report).toContain(snippet);
        expect(report).not.toContain(`${source}:1-1`);
      }
    }
    expectHandled(result);
  });

  it("keeps the valid member of a duplicate recall after skipping its primary note", async () => {
    const sweep = await createSweep({ empty: true });
    const source = "2026-03-01.md";
    const snippet = "Keep the museum reservation under the project account.";
    await fs.writeFile(path.join(sweep.workspaceDir, source), Buffer.of(0x93));
    await fs.writeFile(path.join(sweep.workspaceDir, "memory", source), `${snippet}\nOther text\n`);
    await recall(sweep.workspaceDir, source, snippet, 1, NOW_MS - 1_000);
    await recall(sweep.workspaceDir, source, snippet, 2);
    expectHandled(await sweep.run());
    const report = await sweep.readReport("light");
    expect(report).toContain(`memory/${source}:1-1`);
    expect(report).not.toContain(`memory/${source}:2-2`);
  });

  it("ingests a daily note edit made between Light and REM", async () => {
    const sweep = await createSweep();
    const note = path.join(sweep.workspaceDir, "memory", `${DAY}.md`);
    const added = "Renew the archive storage contract next Tuesday.";
    const read = memoryWorkspaceFiles.readWorkspaceText;
    vi.spyOn(memoryWorkspaceFiles, "readWorkspaceText").mockImplementationOnce(
      async (workspace, file) => {
        const text = await read(workspace, file);
        expect(file).toBe(note);
        await fs.appendFile(note, `- ${added}\n`);
        return text;
      },
    );
    expectHandled(await sweep.run());
    expectHandled(await sweep.run());
    const entries = await readShortTermRecallEntries({
      workspaceDir: sweep.workspaceDir,
      nowMs: NOW_MS,
    });
    expect(entries.map((entry) => entry.snippet)).toContain(added);
  });

  it("keeps distinct saved paths when their citations resolve to the same note", async () => {
    const sweep = await createSweep({ empty: true });
    const alias = "2026-03-01.md";
    const source = `memory/${alias}`;
    await fs.writeFile(path.join(sweep.workspaceDir, alias), Buffer.of(0x93));
    await fs.writeFile(path.join(sweep.workspaceDir, source), FRAGMENT);
    await recall(sweep.workspaceDir, alias, FRAGMENT);
    await recall(sweep.workspaceDir, source, FRAGMENT);
    expectHandled(await sweep.run());
    const report = await sweep.readReport("light");
    expect(report.split(`evidence: ${source}:1-1`)).toHaveLength(3);
  });

  it("keeps the Deep slot when a readable fallback rejects a malformed primary recall", async () => {
    const sweep = await createSweep({ empty: true, promote: true, limit: 1 });
    const primary = "2026-03-01.md";
    const top = "Keep the archive contract in the team vault.";
    const lower = "Retain the backup manifest in the project binder.";
    await fs.writeFile(path.join(sweep.workspaceDir, primary), top);
    await fs.writeFile(path.join(sweep.workspaceDir, "memory/2026-03-02.md"), lower);
    for (let index = 0; index < 3; index += 1) {
      await recall(sweep.workspaceDir, primary, top);
    }
    await recall(sweep.workspaceDir, "memory/2026-03-02.md", lower);
    await fs.writeFile(path.join(sweep.workspaceDir, primary), Buffer.of(0x93));
    await fs.writeFile(
      path.join(sweep.workspaceDir, "memory", primary),
      ["<!-- openclaw:dreaming:light:start -->", top, "<!-- openclaw:dreaming:light:end -->"].join(
        "\n",
      ),
    );
    expectHandled(await sweep.run("cron"));
    const memory = await fs
      .readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8")
      .catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return "";
        }
        throw error;
      });
    expect(memory).not.toContain(lower);
    expect(await sweep.readReport("deep")).toContain("source rehydration");
  });

  it("skips malformed notes before limits and retries corrected copies", async () => {
    const sweep = await createSweep({ promote: true, inline: true, limit: 1 });
    const dir = path.join(sweep.workspaceDir, "memory");
    const today = path.join(dir, `${DAY}.md`);
    const old = "memory/2026-03-01.md";
    const stale = "Keep the museum reservation under the project account.";
    const bad = Buffer.of(0x93, 0x0a);
    await fs.writeFile(today, bad);
    await fs.writeFile(path.join(sweep.workspaceDir, old), bad);
    await fs.writeFile(path.join(dir, "2026-04-04.md"), `- ${FRAGMENT}\n`);
    await recall(sweep.workspaceDir, old, stale);
    expectHandled(await sweep.run("cron"));
    for (const file of [today, path.join(sweep.workspaceDir, old)]) {
      expect(await fs.readFile(file)).toEqual(bad);
    }
    for (const phase of ["light", "rem"]) {
      const report = await sweep.readReport(phase);
      expect(report).toContain("memory/2026-04-04.md");
      expect(report).not.toContain(stale);
    }
    const diary = await sweep.readDreams();
    expect(diary).toContain(old);
    expect(diary).toContain(`${DAY}.md`);
    const memory = path.join(sweep.workspaceDir, "MEMORY.md");
    expect(await fs.readFile(memory, "utf8")).toContain(FRAGMENT);
    const [last] = await readMemoryCoreDreamingRuns({
      workspaceDir: sweep.workspaceDir,
      dreamingEnabled: true,
      cronEnabled: false,
      readCronJobs: async () => [],
    });
    expect(last).toContain("(deep, completed)");
    expect(await sweep.readDreams()).toContain("convert a copy to UTF-8");
    await fs.writeFile(today, "# Corrected note\n");
    await fs.writeFile(path.join(sweep.workspaceDir, old), stale);
    expectHandled(await sweep.run("cron"));
    expect(await fs.readFile(memory, "utf8")).toContain(stale);
  });

  it.each(["light", "rem"])("publishes repair guidance when %s ingestion fails", async (phase) => {
    const sweep = await createSweep({ remLookbackDays: 20 });
    const dir = path.join(sweep.workspaceDir, "memory");
    expectHandled(await sweep.run("cron"));
    const before = await sweep.readReport(phase);
    const bad = path.join(dir, "2026-04-04.md");
    const broken = path.join(dir, phase === "light" ? "2026-04-03.md" : "2026-03-19.md");
    await fs.writeFile(bad, Buffer.of(0x93));
    await fs.writeFile(broken, "Freshly ingested note");
    const healthy = "Move new backup keys to the secure archive.";
    await fs.writeFile(path.join(dir, `${DAY}-retry.md`), `- ${healthy}\n`);
    const read = memoryWorkspaceFiles.readWorkspaceText;
    vi.spyOn(memoryWorkspaceFiles, "readWorkspaceText").mockImplementation((workspace, file) =>
      file === broken
        ? Promise.reject(Object.assign(new Error("Daily read failed"), { code: "EIO" }))
        : read(workspace, file),
    );
    expectHandled(await sweep.run("cron"));
    expect(await sweep.readReport(phase)).toBe(before);
    const report = await fs.readFile(path.join(dir, "dreaming", phase, `${DAY}-repair.md`), "utf8");
    expect(report).toContain(path.basename(bad));
    expect(report).toContain("convert a copy to UTF-8");
    const [last] = await readMemoryCoreDreamingRuns({
      workspaceDir: sweep.workspaceDir,
      dreamingEnabled: true,
      cronEnabled: false,
      readCronJobs: async () => [],
    });
    expect(last).toContain(`(${phase}, failed)`);
    if (phase === "rem") {
      expect(await sweep.readReport("light")).toContain(healthy);
    }
  });

  it("still publishes the prepared Light/REM entry when the deep report fails", async () => {
    const sweep = await createSweep({ promote: true, failDeepReport: true });
    await sweep.run();
    expect(logText(sweep.logger.error)).toContain("dreaming promotion failed");
    expect(logText(sweep.logger.warn)).toContain("failed=1, degraded=0, narrativesPending=0");
    expect(expectNarrative(sweep)?.message).toContain(LASTING);
    expect(diaryEntryCount(await sweep.readDreams())).toBe(1);
  });

  it("publishes prepared Light material when REM report publication fails", async () => {
    const sweep = await createSweep({ failRemReport: true });
    await sweep.run();
    const error = logText(sweep.logger.error);
    expect(error).toContain("rem dreaming failed");
    expect(error).toContain("(while writing the phase report)");
    expect(logText(sweep.logger.warn)).toContain("failed=1, degraded=0, narrativesPending=0");
    expectNarrative(sweep, "anthropic/claude-haiku-4-5");
    expect(diaryEntryCount(await sweep.readDreams())).toBe(1);
  });

  it.each([false, true])("settles the detached diary with Forget=%s", async (forget) => {
    const publish = createDeferred<void>();
    const sweep = await createSweep({ narrativeGate: publish.promise, managedBackground: true });
    await sweep.service.start(sweep.serviceContext);
    let stopped = false;
    let stopping: Promise<void> | undefined;
    try {
      expectHandled(await sweep.run("cron"));
      expect(logText(sweep.logger.info)).toContain("narrativesPending=1");
      expectNarrative(sweep);
      stopping = Promise.resolve(sweep.service.stop?.(sweep.serviceContext)).then(() => {
        stopped = true;
      });
      if (forget) {
        const store = await shortTermTestState.readRecallStore(
          sweep.workspaceDir,
          new Date(NOW_MS).toISOString(),
        );
        const entries = Object.values(store.entries).filter((entry) => entry.snippet === FRAGMENT);
        expect(entries).toHaveLength(1);
        const entryKeys = entries.map((entry) => entry.key);
        const sessionId = "pending-diary-source";
        await recordMemoryEntryOrigins({
          agentId: "main",
          origins: entryKeys.map((entryKey) => ({
            entryKey,
            agentId: "main",
            sessionId,
            sessionKey: "agent:main:main",
            originClass: "owner",
            observedAt: NOW_MS,
          })),
        });
        const forgotten = await forgetMemoryEntries({
          cfg: sweep.config,
          agentId: "main",
          sessionIds: [sessionId],
        });
        expect(forgotten).toMatchObject({
          entryKeys,
          artifacts: { shortTermEntries: 1 },
          refusals: [],
        });
      }
      const dreams = await sweep.readDreams();
      expect(diaryEntryCount(dreams)).toBe(0);
      expect(stopped).toBe(false);
    } finally {
      publish.resolve();
      await (stopping ?? sweep.service.stop?.(sweep.serviceContext));
    }
    expect(stopped).toBe(true);
    const dreams = await sweep.readDreams();
    expect(diaryEntryCount(dreams)).toBe(forget ? 0 : 1);
    if (forget) {
      expect(dreams).not.toContain("The archive glowed softly, entry 1.");
      expect(logText(sweep.logger.info)).toContain("narrative publication skipped");
    } else {
      expect(dreams).toContain("The archive glowed softly, entry 1.");
    }
    expect(sweep.narratives).toHaveLength(1);
  });

  it("publishes the entry when REM ingestion fills a full recall store", async () => {
    const sweep = await createSweep({ remLookbackDays: 20 });
    const recalledAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const recalls = Array.from({ length: 512 }, (_, index) => ({
      key: `memory:recall:${String(index).padStart(3, "0")}`,
      path: `memory/${DAY}.md`,
      startLine: 1,
      endLine: 1,
      source: "memory",
      snippet: `Stored observation ${index}.`,
      recallCount: index < 10 ? 2 : 1,
      dailyCount: index < 10 ? 0 : 5,
      groundedCount: 0,
      totalScore: 0.9,
      maxScore: 0.9,
      firstRecalledAt: recalledAt,
      lastRecalledAt: recalledAt,
      queryHashes: [],
      recallDays: [DAY],
      conceptTags: [],
    }));
    await shortTermTestState.writeRawRecallStore(sweep.workspaceDir, {
      version: 1,
      updatedAt: new Date(NOW_MS).toISOString(),
      entries: Object.fromEntries(recalls.map((entry) => [entry.key, entry])),
    });
    await fs.writeFile(
      path.join(sweep.workspaceDir, "memory", "2026-03-19.md"),
      Array.from(
        { length: 12 },
        (_, index) => `- Archived ledger item ${index + 1} has enough detail to create a chunk.\n`,
      ).join("\n"),
    );

    expectHandled(await sweep.run());
    expectNarrative(sweep);
    expect(diaryEntryCount(await sweep.readDreams())).toBe(1);
  });

  it("does not invent a diary entry for an empty sweep", async () => {
    const sweep = await createSweep({ empty: true });
    expectHandled(await sweep.run());
    expect(sweep.narratives).toHaveLength(0);
    const dreams = await sweep.readDreams();
    expect(diaryEntryCount(dreams)).toBe(0);
  });

  it("reports semantic progress across ingestion, phases, and workspace completion when provided", async () => {
    const sweep = await createSweep();
    const progressDetails: Array<string | undefined> = [];
    expectHandled(await sweep.run("cron", (detail) => progressDetails.push(detail)));
    expect(progressDetails).toContain("dreaming:light:ingest");
    expect(progressDetails).toContain("dreaming:rem:ingest");
    expect(progressDetails).toContain("dreaming:light:prepare");
    expect(progressDetails).toContain("dreaming:rem:prepare");
    expect(progressDetails).toContain("dreaming:deep:rank");
    expect(progressDetails).toContain("dreaming:deep:promote");
    expect(progressDetails).toContain("dreaming:workspace_done");
  });
});
