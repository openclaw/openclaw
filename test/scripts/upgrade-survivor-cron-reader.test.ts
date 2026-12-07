import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  assertLegacyOperatorGatewayState,
  seedLegacyOperatorDefaultCron,
  seedLegacyOperatorGatewayState,
} from "../../scripts/e2e/lib/upgrade-survivor/legacy-operator-state.mjs";
import { withEnvAsync } from "../../src/test-utils/env.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { readJson, writeJson } from "./upgrade-survivor-shard.test-support.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
}));
const originalChildProcess =
  await vi.importActual<typeof import("node:child_process")>("node:child_process");
const dirs = useAutoCleanupTempDirTracker(afterEach);
const jobs = [
  { id: "main-job", name: "survivor-default-owner", effectiveAgentId: "main" },
  { id: "ops-job", name: "survivor-ops-owner", agentId: "ops", effectiveAgentId: "ops" },
];
const marker = (agentId: string) => `OPENCLAW_E2E_LEGACY_OPERATOR_CRON_${agentId.toUpperCase()}`;
const prompt = (agentId: string) => `Reply with exactly ${marker(agentId)}.`;
const entries = jobs.map((job, index) => ({
  jobId: job.id,
  action: "finished",
  ts: 200 + index,
  runAtMs: 100 + index,
  runId: `published-run-${index}`,
  status: "ok",
  summary: marker(job.effectiveAgentId),
  sessionId: `retained-session-${index}`,
  sessionKey: `agent:${job.effectiveAgentId}:cron:${job.id}:run:retained-session-${index}`,
}));
const page = (values: typeof entries, total = values.length, offset = 0) => ({
  entries: values,
  total,
  offset,
  limit: 1,
  hasMore: false,
  nextOffset: null,
});
const reply = (value: unknown) => ({
  pid: 1,
  output: [],
  status: 0,
  signal: null,
  stdout: JSON.stringify(value),
  stderr: "",
});
function mockOpenClaw(handle: (args: string[]) => ReturnType<typeof reply>) {
  vi.mocked(spawnSync).mockImplementation((command, args, options) => {
    if (command !== "openclaw") {
      return originalChildProcess.spawnSync(command, args, options);
    }
    if (!Array.isArray(args)) {
      throw new Error("CLI arguments missing");
    }
    return handle(args);
  });
}
beforeEach(() => {
  vi.mocked(spawnSync).mockReset().mockImplementation(originalChildProcess.spawnSync);
});
afterEach(() => {
  vi.mocked(spawnSync).mockImplementation(originalChildProcess.spawnSync);
});

it.each(["2026.9.4", "2026.9.6", "2026.12.1", "2026.12.2"])(
  "seeds native run rows only through the %s CLI",
  async (version) => {
    const recordsUnresolvedOwner = version === "2026.12.1" || version === "2026.12.2";
    const root = dirs.make("survivor-cron-reader-seed-");
    const baselinePath = path.join(root, "legacy-operator-baseline.json");
    writeJson(baselinePath, {});
    const config = path.join(root, "openclaw.json");
    writeJson(config, { agents: { ownership: "explicit", entries: { main: {}, ops: {} } } });
    if (recordsUnresolvedOwner) {
      const defaultJob = jobs.find((job) => job.name === "survivor-default-owner");
      assert(defaultJob, "default-owner fixture missing");
      fs.mkdirSync(path.join(root, "state"));
      const db = new DatabaseSync(path.join(root, "state/openclaw.sqlite"));
      db.exec(
        "CREATE TABLE cron_jobs (job_id TEXT, agent_id TEXT, job_json TEXT, grant_definition_revision TEXT)",
      );
      db.prepare("INSERT INTO cron_jobs VALUES (?, NULL, ?, ?)").run(
        defaultJob.id,
        JSON.stringify({ id: defaultJob.id, name: defaultJob.name }),
        "baseline-definition",
      );
      db.close();
    }
    const ran = new Set<string>();
    mockOpenClaw((args) => {
      if (args[1] === "add") {
        expect(args.includes("--no-deliver")).toBe(version === "2026.9.6");
        const job = jobs.find((candidate) => candidate.name === args[args.indexOf("--name") + 1])!;
        if (version === "2026.9.6") {
          expect(args[args.indexOf("--message") + 1]).toBe(prompt(job.effectiveAgentId));
          expect(args).not.toContain("--command");
        } else {
          expect(args[args.indexOf("--command") + 1]).toBe("printf survivor-cron");
          expect(args).not.toContain("--message");
        }
        return reply(job);
      }
      if (args[1] === "run") {
        expect(args).toEqual(["cron", "run", args[2], "--wait"]);
        assert(args[2], "missing Cron job ID");
        ran.add(args[2]);
        const job = jobs.find((candidate) => candidate.id === args[2])!;
        fs.appendFileSync(
          path.join(root, "legacy-operator-requests.jsonl"),
          JSON.stringify({
            method: "POST",
            path: "/v1/chat/completions",
            body: { message: marker(job.effectiveAgentId) },
          }) + "\n",
        );
        return reply({ ok: true });
      }
      if (args[1] === "list") {
        expect(recordsUnresolvedOwner).toBe(true);
        expect(args).toEqual(["cron", "list", "--all", "--json"]);
        return reply({ jobs: [{ ...jobs[0], effectiveAgentId: null }, jobs[1]] });
      }
      expect(args[1]).toBe("runs");
      const id = args[args.indexOf("--id") + 1];
      assert(id, "missing Cron history job ID");
      expect(ran.has(id)).toBe(true);
      return reply(page(entries.filter((entry) => entry.jobId === id)));
    });
    await withEnvAsync(
      {
        OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
        OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION: version,
        OPENCLAW_CONFIG_PATH: config,
        OPENCLAW_STATE_DIR: root,
      },
      async () => {
        seedLegacyOperatorDefaultCron();
        seedLegacyOperatorGatewayState();
      },
    );
    const saved = readJson(baselinePath);
    expect(saved.jobs).toHaveLength(2);
    if (recordsUnresolvedOwner) {
      expect(saved.defaultCronOwner).toBeNull();
    } else {
      expect(saved).not.toHaveProperty("defaultCronOwner");
    }
    if (version === "2026.9.6") {
      expect([...ran]).toEqual(["main-job", "ops-job"]);
      expect(saved.jobs.flatMap((job: { history: unknown[] }) => job.history)).toEqual(entries);
      expect(saved.jobs.map((job: { transcriptMarker: string }) => job.transcriptMarker)).toEqual(
        jobs.map((job) => marker(job.effectiveAgentId)),
      );
    } else {
      expect([...ran]).toEqual([]);
      expect(saved.jobs.every((job: { history?: unknown[] }) => job.history === undefined)).toBe(
        true,
      );
    }
  },
);

it.each([
  ["native", "none"],
  ["legacy", "none"],
  ["native", "content"],
  ["legacy", "missing-filter"],
  ...[
    "offset",
    "transcript-duplicate",
    "transcript-other-run",
    "transcript-other-prompt-run",
    "transcript-missing-cursor",
  ].map((damage) => ["native", damage]),
])("checks candidate Cron pages for %s history (%s)", async (source, damage) => {
  const root = dirs.make("survivor-cron-reader-check-");
  writeJson(path.join(root, "legacy-operator-baseline.json"), {
    jobs: jobs.map((job, index) => ({
      ...job,
      ...(source === "native"
        ? { history: [entries[index]], transcriptMarker: marker(job.effectiveAgentId) }
        : {}),
    })),
  });
  const contract = "candidate-doctor-import";
  if (source !== "native") {
    writeJson(path.join(root, "legacy-operator-cron-history.json"), { entries });
    writeJson(path.join(root, "legacy-operator-cron-history-proof.json"), {
      status: "passed",
      contract,
    });
  }
  const transcriptRequests: unknown[] = [];
  mockOpenClaw((args) => {
    if (args[1] === "list") {
      return reply({ jobs });
    }
    if (args[0] === "gateway") {
      expect(args.slice(0, 5)).toEqual([
        "gateway",
        "call",
        "cron.history",
        "--expect-url",
        "ws://127.0.0.1:18789",
      ]);
      const params = args[args.indexOf("--params") + 1];
      assert(params, "missing Cron history parameters");
      const request = JSON.parse(params);
      const index = jobs.findIndex((job) => job.id === request.id);
      const job = jobs[index];
      const entry = entries[index];
      assert(job && entry, "unexpected Cron transcript fixture identity");
      expect(request).toEqual({
        id: job.id,
        runId: entry.runId,
        limit: 1,
        ...(request.cursor ? { cursor: `earlier-${index}` } : {}),
      });
      transcriptRequests.push(request);
      const message = {
        role: "assistant",
        content: request.cursor
          ? prompt(job.effectiveAgentId)
          : damage === "transcript-other-run"
            ? "another run"
            : marker(job.effectiveAgentId),
        __openclaw: {
          id: `${request.cursor && damage !== "transcript-duplicate" ? "prompt" : "answer"}-${index}`,
          seq: request.cursor ? 1 : 2,
          ...(request.cursor ? { turnBoundary: true } : {}),
        },
      };
      if (request.cursor) {
        Object.assign(message, {
          provenance: {
            kind: "internal_system",
            sourceTool: "cron",
            jobId: entry.jobId,
            runId: damage === "transcript-other-prompt-run" ? "another-run" : entry.sessionId,
            sourceSessionKey: entry.sessionKey,
          },
          senderSession: { sessionKey: entry.sessionKey },
        });
      }
      return reply({
        messages: [message],
        ...(!request.cursor && damage !== "transcript-missing-cursor"
          ? { nextCursor: `earlier-${index}` }
          : {}),
      });
    }
    expect(args.slice(0, 2)).toEqual(["cron", "runs"]);
    const selected = entries.filter((entry) => entry.jobId === args[args.indexOf("--id") + 1]);
    if (args.includes("--offset")) {
      return reply(page([], damage === "offset" ? 0 : 1, 1));
    }
    if (args.includes("missing-survivor-run")) {
      return reply(page(damage === "missing-filter" ? selected : []));
    }
    return reply(
      page(
        damage === "content"
          ? selected.map((entry) => ({ ...entry, summary: "changed" }))
          : selected,
      ),
    );
  });
  await withEnvAsync({ OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root }, async () => {
    if (damage === "none") {
      expect(() => assertLegacyOperatorGatewayState("candidate")).not.toThrow();
    } else {
      expect(() => assertLegacyOperatorGatewayState("candidate")).toThrow();
    }
  });
  const proof = readJson(path.join(root, "legacy-operator-candidate-cron-history.json"));
  expect(proof).toMatchObject({
    status: damage === "none" ? "passed" : "failed",
    source: source === "native" ? "published-native-runs" : contract,
  });
  if (damage === "none") {
    expect(proof.pages).toHaveLength(2);
    expect(transcriptRequests).toHaveLength(source === "native" ? 4 : 0);
    if (source === "native") {
      for (const [index, transcriptProof] of proof.pages.entries()) {
        const job = jobs[index];
        const entry = entries[index];
        assert(job && entry, "unexpected Cron transcript proof identity");
        expect(transcriptProof.transcript).toMatchObject({
          sessionId: entry.sessionId,
          sessionKey: entry.sessionKey,
          recent: { messages: [{ role: "assistant", content: marker(job.effectiveAgentId) }] },
          earlier: { messages: [{ role: "assistant", content: prompt(job.effectiveAgentId) }] },
        });
      }
    }
  }
});
