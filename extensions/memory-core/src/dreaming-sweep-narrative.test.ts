import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { RequestScopedSubagentRuntimeError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { listMemoryArtifactProvenance } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { MEMORY_DREAMING_SYSTEM_EVENT_TEXT } from "openclaw/plugin-sdk/memory-core-host-status";
import { readMemoryHostEvents } from "openclaw/plugin-sdk/memory-host-events";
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
import { MANAGED_DREAMING_DECLARATION_KEY } from "./dreaming-cron-contract.js";
import { appendNarrativeEntry } from "./dreaming-dreams-file.js";
import type { DreamingCompletion } from "./dreaming-narrative.js";
import { registerShortTermPromotionDreaming } from "./dreaming.js";
import { recordMemoryEntryOrigins } from "./memory-entry-origins.js";
import { forgetMemoryEntries } from "./memory-forget.js";
import * as memoryWorkspaceFiles from "./memory-workspace-files.js";
import {
  rankShortTermPromotionCandidates,
  recordShortTermRecalls,
} from "./short-term-promotion.js";
import {
  configureMemoryCoreDreamingStateForTests,
  createMemoryCoreTestHarness,
  dreamingTestState,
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
    jobId?: string;
  },
) => Promise<unknown>;

const execution = (model: string) => ({ execution: { model }, limit: 10 });
const logText = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.flat().join("\n");
const expectHandled = (result: unknown, status = "processed") =>
  expect(result).toEqual({ handled: true, reason: `memory-core: short-term dreaming ${status}` });
const expectUnreadableHandled = (result: unknown) => expectHandled(result, "degraded");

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
    failDeepReport?: boolean;
    failRemReport?: boolean;
    narrativeGate?: Promise<void>;
    timeoutSeconds?: number | null;
    managedBackground?: boolean;
    remLookbackDays?: number;
    promotionLimit?: number;
    phaseLimit?: number;
    bootstrapMaxChars?: number;
    maxPromotedSnippetTokens?: number;
    storageMode?: "inline" | "separate";
    otherWorkspaceDir?: string;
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
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        ...(options.bootstrapMaxChars ? { bootstrapMaxChars: options.bootstrapMaxChars } : {}),
        workspace: workspaceDir,
        ...(options.timeoutSeconds === null
          ? {}
          : { timeoutSeconds: options.timeoutSeconds ?? 180 }),
      },
      entries: {
        main: { workspace: workspaceDir },
        ...(options.otherWorkspaceDir ? { other: { workspace: options.otherWorkspaceDir } } : {}),
      },
    },
    plugins: {
      entries: {
        "memory-core": {
          config: {
            dreaming: {
              enabled: true,
              timezone: "UTC",
              storage: {
                mode: options.storageMode ?? "separate",
                separateReports: options.storageMode !== "inline",
              },
              phases: {
                light: {
                  ...execution("anthropic/claude-haiku-4-5"),
                  limit: options.phaseLimit ?? 10,
                  enabled: options.phaseLimit !== 0,
                  lookbackDays: 2,
                },
                rem: {
                  ...execution("xai/grok-4.1-fast"),
                  limit: options.phaseLimit ?? 10,
                  enabled: options.phaseLimit !== 0,
                  lookbackDays: options.remLookbackDays ?? 2,
                  minPatternStrength: 0,
                },
                deep: {
                  ...execution("openai/gpt-5.4"),
                  limit: options.promotionLimit ?? 10,
                  ...(options.maxPromotedSnippetTokens
                    ? { maxPromotedSnippetTokens: options.maxPromotedSnippetTokens }
                    : {}),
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
      return { text: "" };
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
  const run = async (trigger: "heartbeat" | "cron" = "heartbeat", jobId?: string) => {
    const sessionKey = "agent:main:main";
    return await beforeReply(
      { cleanedBody: MEMORY_DREAMING_SYSTEM_EVENT_TEXT },
      { trigger, agentId: "main", workspaceDir, sessionKey, jobId },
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
    readReport: (phase: string) =>
      fs.readFile(path.join(workspaceDir, "memory", "dreaming", phase, `${DAY}.md`), "utf8"),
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

  it("promotes today's note after inline reports update it", async () => {
    const sweep = await createSweep({ promote: true, storageMode: "inline" });
    expectHandled(await sweep.run());
    const note = await fs.readFile(path.join(sweep.workspaceDir, "memory", `${DAY}.md`), "utf8");
    expect(note).toContain("openclaw:dreaming:light:start");
    expect(note).toContain("openclaw:dreaming:rem:start");
    expect(await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8")).toContain(
      FRAGMENT,
    );
  });

  it.each(["unused EIO", "selected EIO", "fresh EIO", "skipped then fresh EIO"])(
    "checks recall files in selection order (%s)",
    async (scenario) => {
      const sweep = await createSweep({
        empty: true,
        phaseLimit: 1,
        promote: scenario === "selected EIO",
      });
      const healthyPath = "memory/2026-03-01.md";
      const fresh = scenario.endsWith("fresh EIO");
      const brokenPath = fresh ? "memory/2026-04-04.md" : "memory/2026-03-02.md";
      if (scenario === "skipped then fresh EIO") {
        await fs.writeFile(path.join(sweep.workspaceDir, "memory", `${DAY}.md`), Buffer.of(0x93));
      }
      const brokenSnippet = "Keep the museum reservation.";
      for (const [sourcePath, snippet] of [
        [healthyPath, FRAGMENT],
        [brokenPath, brokenSnippet],
      ] as const) {
        const broken = sourcePath === brokenPath;
        const first = scenario === "unused EIO" ? !broken : broken;
        await fs.writeFile(path.join(sweep.workspaceDir, sourcePath), snippet);
        await recordShortTermRecalls({
          workspaceDir: sweep.workspaceDir,
          query: snippet,
          nowMs: NOW_MS - (first ? 0 : 1_000),
          results: [
            { path: sourcePath, startLine: 1, endLine: 1, score: 0.9, snippet, source: "memory" },
          ],
        });
      }
      const brokenFile = await fs.realpath(path.join(sweep.workspaceDir, brokenPath));
      const readWorkspaceFile = memoryWorkspaceFiles.readWorkspaceFile;
      const reads = vi
        .spyOn(memoryWorkspaceFiles, "readWorkspaceFile")
        .mockImplementation((workspaceDir, file) =>
          file === brokenFile
            ? Promise.reject(Object.assign(new Error("Recall input/output error"), { code: "EIO" }))
            : readWorkspaceFile(workspaceDir, file),
        );

      const result = await sweep.run();
      if (fresh) {
        const events = await readMemoryHostEvents({ workspaceDir: sweep.workspaceDir });
        const phases = events.filter((event) => event.type === "memory.dream.completed");
        expect(phases).toMatchObject([
          {
            phase: "light",
            outcome: "failed",
            error: expect.stringContaining("Recall input/output error"),
          },
        ]);
        if (scenario === "skipped then fresh EIO") {
          expect(phases[0]?.error).toContain(`${DAY}.md`);
          const [last] = await readMemoryCoreDreamingRuns({
            workspaceDir: sweep.workspaceDir,
            dreamingEnabled: true,
            cronEnabled: false,
            readCronJobs: async () => [],
          });
          expect(last).toContain("(light, failed)");
        }
        await expect(sweep.readReport("rem")).rejects.toHaveProperty("code", "ENOENT");
        return;
      }
      if (scenario === "selected EIO") {
        expectUnreadableHandled(result);
        expect(await sweep.readReport("deep")).toContain(brokenPath);
        const memory = await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8");
        expect(memory).toContain(FRAGMENT);
        expect(memory).not.toContain(brokenSnippet);
      } else {
        expectHandled(result);
        expect(reads).not.toHaveBeenCalledWith(sweep.workspaceDir, brokenFile);
      }
      for (const phase of ["light", "rem"]) {
        const report = await sweep.readReport(phase);
        expect(report).toContain(healthyPath);
        expect(report).not.toContain(brokenSnippet);
      }
      const modelInputs = JSON.stringify(sweep.narratives);
      expect(modelInputs).toContain(FRAGMENT);
      expect(modelInputs).not.toContain(brokenSnippet);
    },
  );

  it("isolates malformed inline and recalled sources, then retries corrected files", async () => {
    const sweep = await createSweep({
      promote: true,
      storageMode: "inline",
      promotionLimit: 1,
      phaseLimit: 1,
    });
    const today = path.join(sweep.workspaceDir, "memory", `${DAY}.md`);
    const recalledPath = "memory/2026-04-04.md";
    const recalledFile = path.join(sweep.workspaceDir, recalledPath);
    const olderPath = "memory/2026-03-01.md";
    const olderFile = path.join(sweep.workspaceDir, olderPath);
    const olderText = "Keep the museum parking receipt with the reservation.";
    const directoryPath = "memory/2026-03-02.md";
    const directoryText = "Keep the retired directory-source reminder.";
    const aliasPath = "2026-03-03.md";
    const aliasFile = path.join(sweep.workspaceDir, "memory", aliasPath);
    const aliasText = "Keep the legacy receipt alias.";
    const repaired = "Keep the museum reservation under the project account.";
    for (let day = 4; day >= 0; day -= 1) {
      await recordShortTermRecalls({
        workspaceDir: sweep.workspaceDir,
        query: `museum reservation ${day}`,
        nowMs: NOW_MS - day * 86_400_000,
        results: [
          {
            path: recalledPath,
            startLine: 1,
            endLine: 1,
            score: 0.9,
            snippet: repaired,
            source: "memory",
          },
        ],
      });
    }
    await recordShortTermRecalls({
      workspaceDir: sweep.workspaceDir,
      query: "museum parking",
      nowMs: NOW_MS,
      results: [
        {
          path: olderPath,
          startLine: 1,
          endLine: 1,
          score: 0.9,
          snippet: olderText,
          source: "memory",
        },
        {
          path: directoryPath,
          startLine: 1,
          endLine: 1,
          score: 0.9,
          snippet: directoryText,
          source: "memory",
        },
        {
          path: aliasPath,
          startLine: 1,
          endLine: 1,
          score: 0.9,
          snippet: aliasText,
          source: "memory",
        },
      ],
    });
    const malformed = Buffer.from([0x93, 0x0a]);
    await fs.writeFile(today, malformed);
    await fs.writeFile(recalledFile, malformed);
    await fs.writeFile(olderFile, malformed);
    await fs.mkdir(path.join(sweep.workspaceDir, directoryPath));
    const rootAlias = path.join(sweep.workspaceDir, aliasPath);
    if (process.platform === "win32") {
      await fs.mkdir(rootAlias);
    } else {
      execFileSync("mkfifo", [rootAlias], { timeout: 5_000 });
    }
    await fs.writeFile(aliasFile, malformed);
    await fs.writeFile(path.join(sweep.workspaceDir, "memory", "2026-04-03.md"), `- ${FRAGMENT}\n`);
    const outcome = await sweep.run("cron");
    const ranked = await rankShortTermPromotionCandidates({
      workspaceDir: sweep.workspaceDir,
      minScore: 0,
      minRecallCount: 0,
      minUniqueQueries: 0,
      includePromoted: true,
      nowMs: NOW_MS,
    });
    expect(ranked[0]?.path).toBe(recalledPath);
    expect(ranked.slice(1)).toEqual(
      expect.arrayContaining([expect.objectContaining({ snippet: FRAGMENT })]),
    );
    expectUnreadableHandled(outcome);
    for (const file of [today, recalledFile, olderFile, aliasFile]) {
      expect(await fs.readFile(file)).toEqual(malformed);
    }
    const memoryPath = path.join(sweep.workspaceDir, "MEMORY.md");
    const memory = await fs.readFile(memoryPath, "utf8");
    expect(memory).toContain(FRAGMENT);
    expect(memory).not.toContain(repaired);
    expect(memory.match(/<!-- openclaw-memory-promotion:/g)).toHaveLength(1);
    const deepReport = await sweep.readDreams();
    expect(deepReport).toContain("Promoted 1 candidate(s)");
    expect(deepReport).toContain("Skipped memory files");
    expect(deepReport).toContain(olderFile);
    expect(deepReport).toContain(recalledFile);
    expect(deepReport).toContain("convert a copy to UTF-8");
    for (const phase of ["light", "rem"]) {
      const report = await sweep.readReport(phase);
      expect(report).toContain("Skipped memory files");
      expect(report).toContain("memory/2026-04-03.md:1-1");
      expect(report).not.toContain(repaired);
      expect(report).not.toContain(olderText);
    }
    const modelInputs = JSON.stringify([...sweep.narratives, ...sweep.consolidations]);
    expect(modelInputs).toContain(FRAGMENT);
    expect(modelInputs).not.toContain(repaired);
    expect(modelInputs).not.toContain(olderText);
    expect(modelInputs).not.toContain(directoryText);
    expect(modelInputs).not.toContain(aliasText);
    expect(await sweep.readDreams()).toContain(recalledPath);
    expect(logText(sweep.logger.warn)).toContain("failed=1, degraded=0");
    const ingestion = await dreamingTestState.readDailyIngestionState(sweep.workspaceDir);
    expect(ingestion.files[recalledPath]?.lastDreamingDayIngested).toBeUndefined();

    await fs.writeFile(today, "# Repaired daily note\n");
    await fs.writeFile(recalledFile, `${repaired}\n`);
    await fs.writeFile(olderFile, `${olderText}\n`);
    await fs.rm(rootAlias, { recursive: true });
    await fs.writeFile(aliasFile, `${aliasText}\n`);
    expectHandled(await sweep.run("cron"));
    expect(await fs.readFile(memoryPath, "utf8")).toContain(repaired);
    expect(
      (await dreamingTestState.readDailyIngestionState(sweep.workspaceDir)).files[recalledPath]
        ?.lastDreamingDayIngested,
    ).toBe(DAY);
  });

  it.each([false, true])(
    "selects dreaming inputs from the matching legacy source (primary matches: %s)",
    async (primaryMatches) => {
      const sweep = await createSweep({
        promote: true,
        empty: true,
        promotionLimit: 1,
        phaseLimit: 1,
      });
      const legacyPath = "2026-03-01.md";
      const legacySnippet = "Keep the museum reservation under the project account.";
      const fallback = path.join(sweep.workspaceDir, "memory", legacyPath);
      const malformed = Buffer.from([0x93, 0x0a]);
      await fs.writeFile(
        path.join(sweep.workspaceDir, legacyPath),
        primaryMatches
          ? [
              "<!-- openclaw:dreaming:light:start -->",
              legacySnippet,
              "<!-- openclaw:dreaming:light:end -->",
              legacySnippet,
              "",
            ].join("\n")
          : "Unrelated replacement note.\n",
      );
      await fs.writeFile(fallback, malformed);
      await fs.writeFile(path.join(sweep.workspaceDir, "memory/2026-03-02.md"), `${FRAGMENT}\n`);
      for (let recall = 0; recall < 3; recall += 1) {
        await recordShortTermRecalls({
          workspaceDir: sweep.workspaceDir,
          query: `legacy source ${recall}`,
          nowMs: NOW_MS,
          results: [
            {
              path: legacyPath,
              startLine: 2,
              endLine: 2,
              score: 0.9,
              snippet: legacySnippet,
              source: "memory",
            },
            ...(recall === 0
              ? [
                  {
                    path: "memory/2026-03-02.md",
                    startLine: 1,
                    endLine: 1,
                    score: 0.9,
                    snippet: FRAGMENT,
                    source: "memory" as const,
                  },
                ]
              : []),
          ],
        });
      }
      const result = await sweep.run();
      if (primaryMatches) {
        expectHandled(result);
      } else {
        expectUnreadableHandled(result);
      }
      const memory = await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8");
      expect(memory).toContain(primaryMatches ? legacySnippet : FRAGMENT);
      expect(memory).not.toContain(primaryMatches ? FRAGMENT : legacySnippet);
      if (primaryMatches) {
        expect(memory).toContain("source=2026-03-01.md:4-4");
      }
      expect(memory.match(/<!-- openclaw-memory-promotion:/g)).toHaveLength(1);
      expect(await fs.readFile(fallback)).toEqual(malformed);
      for (const phase of ["light", "rem"]) {
        const report = await sweep.readReport(phase);
        expect(report).toContain(primaryMatches ? "2026-03-01.md:2-2" : "memory/2026-03-02.md:1-1");
        expect(report).not.toContain(primaryMatches ? FRAGMENT : legacySnippet);
      }
      const modelInputs = JSON.stringify([...sweep.narratives, ...sweep.consolidations]);
      expect(modelInputs).toContain(primaryMatches ? legacySnippet : FRAGMENT);
      expect(modelInputs).not.toContain(primaryMatches ? FRAGMENT : legacySnippet);
    },
  );

  it.each(["UTF-8", "EIO"])("reuses a healthy fallback after %s", async (failure) => {
    const sweep = await createSweep({
      promote: true,
      empty: true,
      promotionLimit: 1,
      phaseLimit: 1,
    });
    const alias = "2026-03-01.md";
    const primary = path.join(sweep.workspaceDir, alias);
    const fallback = path.join(sweep.workspaceDir, "memory", alias);
    const malformed = Buffer.from([0x93, 0x0a]);
    const snippets = Array.from(
      { length: 50 },
      (_, index) => `Retain archive record ${index} for the museum project.`,
    );
    await fs.writeFile(primary, malformed);
    await fs.writeFile(fallback, `${snippets.join("\n")}\n`);
    await recordShortTermRecalls({
      workspaceDir: sweep.workspaceDir,
      query: "archive records",
      nowMs: NOW_MS,
      results: snippets.map((snippet, index) => ({
        path: alias,
        startLine: index + 1,
        endLine: index + 1,
        score: 0.9,
        snippet,
        source: "memory",
      })),
    });
    const read = memoryWorkspaceFiles.readWorkspaceFile;
    const reads = vi.spyOn(memoryWorkspaceFiles, "readWorkspaceFile");
    if (failure === "EIO") {
      reads.mockImplementation((dir, file) =>
        file === primary
          ? Promise.reject(Object.assign(new Error("Read failed"), { code: "EIO" }))
          : read(dir, file),
      );
    }
    expectUnreadableHandled(await sweep.run());
    expect(await sweep.readReport("deep")).toContain(failure);
    const memory = await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8");
    expect(snippets.some((snippet) => memory.includes(snippet))).toBe(true);
    expect(memory.match(/<!-- openclaw-memory-promotion:/g)).toHaveLength(1);
    expect(reads.mock.calls.filter(([, file]) => file === primary)).toHaveLength(1);
    expect(reads.mock.calls.filter(([, file]) => file === fallback).length).toBeLessThanOrEqual(3);
    expect(await fs.readFile(primary)).toEqual(malformed);
  });

  const rankCases = [
    "quarantined",
    "mixed",
    "denied",
    "unreadable",
    "fallback EIO",
    ...(process.platform === "win32" ? [] : ["fallback loop"]),
    "quarantined fallback",
    "missing provenance",
    "raw transcript",
  ];
  it.each(rankCases)("keeps rank and budget (%s)", async (scenario) => {
    const inaccessible = scenario === "denied" || scenario.startsWith("fallback ");
    const mixed = scenario === "mixed" || inaccessible || scenario === "quarantined fallback";
    const transcript = scenario === "raw transcript";
    const deepOnly = scenario === "unreadable" || scenario === "missing provenance" || transcript;
    const sweep = await createSweep({
      promote: true,
      empty: true,
      phaseLimit: deepOnly ? 0 : 10,
      promotionLimit: 2,
      bootstrapMaxChars: 1_000,
      maxPromotedSnippetTokens: 2_000,
    });
    const blockedPath = transcript
      ? "memory/.dreams/session-corpus/2026-03-01.txt"
      : "memory/2026-03-01.md";
    const recallPath = mixed ? "2026-03-01.md" : blockedPath;
    if (mixed) {
      const badNote = scenario === "mixed" ? `memory/${DAY}.md` : recallPath;
      await fs.writeFile(path.join(sweep.workspaceDir, badNote), Buffer.from([0x93, 0x0a]));
    }
    const blockedSnippet = transcript ? "User: Keep the ticket." : "Keep the museum reservation.";
    const snippets = [
      blockedSnippet,
      FRAGMENT,
      "Retain the detailed operational record. ".repeat(80).trim(),
    ];
    for (const [index, snippet] of snippets.entries()) {
      const sourcePath = index === 0 ? blockedPath : `memory/2026-03-0${index + 1}.md`;
      const file = path.join(sweep.workspaceDir, sourcePath);
      await fs.mkdir(path.dirname(file), { recursive: true });
      if (index === 0 && scenario === "fallback loop") {
        await fs.symlink(path.basename(file), file);
      } else {
        await fs.writeFile(file, `${snippet}\n`);
      }
      for (let recall = 0; recall < 3 - index; recall += 1) {
        await recordShortTermRecalls({
          workspaceDir: sweep.workspaceDir,
          query: `rank window ${index} ${recall}`,
          nowMs: NOW_MS,
          results: [
            {
              path: index === 0 ? recallPath : sourcePath,
              provenance: { originClass: "agent", sessionKind: "interactive", observedAt: NOW_MS },
              startLine: 1,
              endLine: 1,
              score: 0.9,
              snippet,
              source: "memory",
            },
          ],
        });
      }
    }
    if (scenario === "missing provenance") {
      const store = await shortTermTestState.readRecallStore(
        sweep.workspaceDir,
        new Date(NOW_MS).toISOString(),
      );
      for (const entry of Object.values(store.entries)) {
        if (entry.path === recallPath) {
          delete entry.provenance;
        }
      }
      await shortTermTestState.writeRawRecallStore(sweep.workspaceDir, store);
    } else if (!inaccessible && !transcript) {
      vi.mocked(listMemoryArtifactProvenance).mockResolvedValue([
        {
          relativePath: scenario === "quarantined fallback" ? blockedPath : recallPath,
          provenance: { fileHash: "quarantined", originClass: "untrusted", observedAt: NOW_MS },
        },
      ]);
    }
    const readWorkspaceFile = memoryWorkspaceFiles.readWorkspaceFile;
    vi.spyOn(memoryWorkspaceFiles, "readWorkspaceFile").mockImplementation((workspaceDir, file) => {
      if (file === path.join(sweep.workspaceDir, blockedPath)) {
        const code = scenario === "denied" || scenario === "mixed" ? "EACCES" : "EIO";
        return Promise.reject(Object.assign(new Error("Unavailable recall"), { code }));
      }
      return readWorkspaceFile(workspaceDir, file);
    });
    const result = await sweep.run("cron");
    if (mixed) {
      expectUnreadableHandled(result);
    } else {
      expectHandled(result);
    }
    const memory = await fs.readFile(path.join(sweep.workspaceDir, "MEMORY.md"), "utf8");
    expect(memory).toContain(FRAGMENT);
    expect(memory).not.toContain(blockedSnippet);
    expect(memory).not.toContain("detailed operational record");
    expect(memory.length).toBeLessThanOrEqual(1_000);
    expect(await sweep.readReport("deep")).toContain(
      inaccessible ? "source rehydration" : transcript ? "contamination" : "origin",
    );
    if (mixed) {
      for (const phase of ["light", "rem"]) {
        const report = await sweep.readReport(phase);
        expect(report).toContain("memory/2026-03-02.md:1-1");
        expect(report).not.toContain("2026-03-01.md:1-1");
        expect(report).not.toContain(blockedSnippet);
      }
      const modelInputs = JSON.stringify(sweep.narratives);
      expect(modelInputs).toContain(FRAGMENT);
      expect(modelInputs).not.toContain(blockedSnippet);
    }
  });

  it("reports skipped notes separately when the Deep diary is malformed", async () => {
    const sweep = await createSweep({
      empty: true,
      promote: true,
      phaseLimit: 0,
      storageMode: "inline",
    });
    const diary = path.join(sweep.workspaceDir, "DREAMS.md");
    const source = "memory/2026-04-04.md";
    const malformed = Buffer.from([0x93]);
    await fs.writeFile(diary, malformed);
    await fs.writeFile(path.join(sweep.workspaceDir, source), malformed);
    await recordShortTermRecalls({
      workspaceDir: sweep.workspaceDir,
      query: FRAGMENT,
      nowMs: NOW_MS,
      results: [
        { path: source, startLine: 1, endLine: 1, score: 0.9, snippet: FRAGMENT, source: "memory" },
      ],
    });
    expectUnreadableHandled(await sweep.run());
    expect(await fs.readFile(diary)).toEqual(malformed);
    const report = await sweep.readReport("deep");
    expect(report).toContain(path.basename(source));
    expect(report).toContain("convert a copy to UTF-8");
  });

  it("only reports a skipped note as a job error for managed dreaming", async () => {
    const sweep = await createSweep();
    await fs.writeFile(path.join(sweep.workspaceDir, "memory", "2026-04-04.md"), Buffer.of(0x93));
    const cron = {
      isEnabled: async () => false,
      list: async () => [
        { id: "conversation", sessionTarget: "current" },
        { id: "other", sessionTarget: "isolated" },
        {
          id: "managed",
          sessionTarget: "isolated",
          declarationKey: MANAGED_DREAMING_DECLARATION_KEY,
        },
      ],
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      removeStaleJobFamily: vi.fn(),
    };
    await sweep.service.start({ ...sweep.serviceContext, getCron: () => cron });
    try {
      expectUnreadableHandled(await sweep.run("cron", "conversation"));
      expectUnreadableHandled(await sweep.run("cron", "other"));
      expect(await sweep.readReport("deep")).toContain("2026-04-04.md");
      expect(await sweep.run("cron", "managed")).toEqual({
        handled: true,
        reason: "memory-core: short-term dreaming degraded",
        reply: {
          isError: true,
          text: "Dreaming skipped unreadable memory files. See each affected workspace's DREAMS.md or memory/dreaming/ reports for details and repair guidance.",
        },
      });
    } finally {
      await sweep.service.stop?.(sweep.serviceContext);
    }
  });

  it("keeps another workspace's unreadable-file details out of the hook reply", async () => {
    const otherWorkspaceDir = await createTempWorkspace("private-client-");
    const file = path.join(otherWorkspaceDir, "memory", "2026-04-04.md");
    const malformed = Buffer.from("- Book the café for Thursday.\n", "latin1");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, malformed);
    await fs.writeFile(path.join(otherWorkspaceDir, "memory", `${DAY}.md`), `- ${FRAGMENT}\n`);
    const sweep = await createSweep({ promote: true, otherWorkspaceDir });

    expectUnreadableHandled(await sweep.run("cron"));
    expect(await fs.readFile(file)).toEqual(malformed);
    const warnings = logText(sweep.logger.warn);
    expect(warnings).toContain(path.basename(file));
    expect(warnings).toMatch(/UTF-8/i);
    for (const workspaceDir of [sweep.workspaceDir, otherWorkspaceDir]) {
      expect(await fs.readFile(path.join(workspaceDir, "MEMORY.md"), "utf8")).toContain(FRAGMENT);
    }
    for (const phase of ["light", "rem", "deep"]) {
      const report = await fs.readFile(
        path.join(otherWorkspaceDir, "memory", "dreaming", phase, `${DAY}.md`),
        "utf8",
      );
      expect(report).toContain(file);
      expect(report).toContain("convert a copy to UTF-8");
      expect(await sweep.readReport(phase)).not.toContain(file);
    }
    const events = await readMemoryHostEvents({ workspaceDir: otherWorkspaceDir });
    const deep = events.filter(
      (event) => event.type === "memory.dream.completed" && event.phase === "deep",
    );
    expect(deep).toMatchObject([{ outcome: "failed", error: expect.stringContaining(file) }]);
  });

  it("still publishes the prepared Light/REM entry when the deep report fails", async () => {
    const sweep = await createSweep({ promote: true, failDeepReport: true });
    await sweep.run();
    expect(logText(sweep.logger.error)).toContain("dreaming promotion failed");
    expect(logText(sweep.logger.warn)).toContain("failed=1, degraded=0, narrativesPending=0");
    expect(expectNarrative(sweep)?.message).toContain(LASTING);
    expect(diaryEntryCount(await sweep.readDreams())).toBe(1);
  });

  it("keeps the REM ingestion failure visible after publishing healthy Light work", async () => {
    const sweep = await createSweep({ remLookbackDays: 20 });
    const memory = path.join(sweep.workspaceDir, "memory");
    await fs.writeFile(path.join(memory, "2026-04-04.md"), Buffer.of(0x93));
    const older = path.join(memory, "2026-03-26.md");
    await fs.writeFile(older, "Older daily note");
    const broken = await fs.realpath(older);
    const read = memoryWorkspaceFiles.readWorkspaceFile;
    vi.spyOn(memoryWorkspaceFiles, "readWorkspaceFile").mockImplementation((dir, file) =>
      file === broken
        ? Promise.reject(Object.assign(new Error("REM read failed"), { code: "EIO" }))
        : read(dir, file),
    );
    expectUnreadableHandled(await sweep.run());
    expect(await sweep.readReport("light")).toContain(FRAGMENT);
    expect(diaryEntryCount(await sweep.readDreams())).toBe(1);
    const [last] = await readMemoryCoreDreamingRuns({
      workspaceDir: sweep.workspaceDir,
      dreamingEnabled: true,
      cronEnabled: false,
      readCronJobs: async () => [],
    });
    expect(last).toContain("(rem, failed)");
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
});
