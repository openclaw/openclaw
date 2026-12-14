import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.ts";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import type { SessionsListResult } from "../../src/gateway/session-utils.types.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { generateTeamShapeFixture, parseTeamShapeOptions } from "./team-shape-fixture.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    port: { type: "string", default: "42834" },
    seconds: { type: "string", default: "60" },
    now: { type: "string" },
    profiles: { type: "boolean", default: false },
    "source-ref": { type: "string" },
    "count-visits": { type: "boolean", default: false },
  },
});
const root = values["state-dir"];
const port = Number(values.port);
const seconds = Number(values.seconds);
assert(root && port > 1024 && seconds >= 5);
const files = new Map<string, readonly (readonly [string, string])[]>([
  [
    "src/gateway/session-row-selection.ts",
    [
      [
        "  const groups = new Map",
        "  globalThis.activityProfileProbe.builds++; const groups = new Map",
      ],
    ],
  ],
  [
    "src/gateway/session-list-filters.ts",
    values["count-visits"]
      ? [
          [
            'for (const pair of params.entries("all")) {',
            'for (const pair of params.entries("all")) { globalThis.activityProfileProbe.referenceRows++;',
          ],
          [
            "for (const pair of candidateEntries) {",
            "for (const pair of candidateEntries) { globalThis.activityProfileProbe.filteredRows++;",
          ],
        ]
      : [],
  ],
  [
    "src/gateway/session-utils-list.ts",
    [
      [
        "const selectPage = () => {",
        "const selectPage = () => { const probeStart = globalThis.activityProfileProbe.start();",
      ],
      [
        "prepareSyncMs += performance.now() - started;",
        "prepareSyncMs += performance.now() - started; globalThis.activityProfileProbe.finish(opts, probeStart, performance.now() - started);",
      ],
      [
        "params.onResult?.(result);",
        "globalThis.activityProfileProbe.request(opts, prepareSyncMs, performance.now() - rowsStarted); params.onResult?.(result);",
      ],
    ],
  ],
]);
for (const filename of [
  "src/gateway/session-row-presentation.ts",
  "src/gateway/session-row-publication.ts",
  "src/gateway/session-row-selection-facts.ts",
  "src/gateway/session-list-view-cache.ts",
  "src/gateway/session-identity-projection.ts",
  "src/state/user-profile-list.ts",
  "src/state/user-profile-identity.read.ts",
]) {
  files.set(filename, []);
}
const sources = new Map<string, string>();
for (const [filename, replacements] of files) {
  const url = new URL(`../../${filename}`, import.meta.url);
  let source = values["source-ref"]
    ? execFileSync("git", ["show", `${values["source-ref"]}:${filename}`], { encoding: "utf8" })
    : readFileSync(url, "utf8");
  const probes = [...replacements];
  if (
    values["count-visits"] &&
    filename === "src/gateway/session-list-filters.ts" &&
    source.includes("profilePass")
  ) {
    probes.push(
      [
        "for (const pair of index.entries(id)) {",
        "for (const pair of index.entries(id)) { globalThis.activityProfileProbe.referenceRows++;",
      ],
      [
        "for (const pair of candidateEntries) {",
        "for (const pair of candidateEntries) { if (facetsOnly) globalThis.activityProfileProbe.facetRows++;",
      ],
    );
  }
  for (const [before, after] of probes) {
    assert(source.includes(before), `Missing probe anchor in ${filename}: ${before}`);
    source = source.replace(before, after);
  }
  sources.set(url.href, source);
}
registerHooks({
  load(url, context, nextLoad) {
    const source: string | undefined = sources.get(url);
    return source === undefined
      ? nextLoad(url, context)
      : { format: "module-typescript", source, shortCircuit: true };
  },
});
type Counts = {
  builds: number;
  referenceRows: number;
  filteredRows: number;
  facetRows: number;
};
const slices = new Map<string, Array<Counts & { ms: number }>>();
const requests = new Map<string, number[]>();
const workload = (params: SessionsListParams) =>
  params.involvingProfileId ? "profile" : (params.source ?? "other");
const probe = {
  builds: 0,
  referenceRows: 0,
  filteredRows: 0,
  facetRows: 0,
  start(): Counts {
    return {
      builds: this.builds,
      referenceRows: this.referenceRows,
      filteredRows: this.filteredRows,
      facetRows: this.facetRows,
    };
  },
  finish(params: SessionsListParams, start: Counts, ms: number) {
    const type = workload(params);
    const samples = slices.get(type) ?? [];
    samples.push({
      ms,
      builds: this.builds - start.builds,
      referenceRows: this.referenceRows - start.referenceRows,
      filteredRows: this.filteredRows - start.filteredRows,
      facetRows: this.facetRows - start.facetRows,
    });
    slices.set(type, samples);
  },
  request(params: SessionsListParams, selectMs: number, presentationMs: number) {
    const type = workload(params);
    const samples = requests.get(type) ?? [];
    samples.push(selectMs + presentationMs);
    requests.set(type, samples);
  },
};
Object.assign(globalThis, { activityProfileProbe: probe });

const inventory = 45_000;
const now = values.now ? Number(values.now) : Math.floor(Date.now() / 3_600_000) * 3_600_000;
assert(Number.isSafeInteger(now) && now > 0 && now <= Date.now());
const { env } = await generateTeamShapeFixture(
  parseTeamShapeOptions([
    "--state-dir",
    root,
    "--port",
    String(port),
    "--sessions",
    "1",
    "--runs",
    "0",
    "--cron",
    "0",
    "--projects",
    "0",
    "--approvals",
    "0",
    "--transcript-mib",
    "0",
    "--now",
    String(now),
  ]),
);
process.env = env;
const { runOpenClawAgentWriteTransaction } = await import("../../src/state/openclaw-agent-db.js");
const { writeSessionEntry } =
  await import("../../src/config/sessions/session-accessor.sqlite-entry-store.js");
const agent = { agentId: "main" };
const liveKeys: string[] = [];
let rng = 967;
const random = () => {
  rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
  return rng / 2 ** 32;
};
for (let offset = 1; offset < inventory; offset += 200) {
  const committed = runOpenClawAgentWriteTransaction((database) => {
    for (let index = offset; index < Math.min(offset + 200, inventory); index++) {
      const key = `agent:main:activity-fixture-${index}`;
      const archived = index % 5 < 3;
      const updatedAt = now - Math.floor(random() ** 2 * 45 * 24) * 3_600_000;
      const creator = Math.floor(random() * 24);
      writeSessionEntry(database, key, {
        sessionId: `activity-fixture-${index}`,
        label: `Synthetic ${Math.floor(random() * 30)}`,
        updatedAt,
        createdAt: updatedAt - 60_000,
        lastActivityAt: updatedAt,
        createdVia: "operator",
        createdActor: { type: "human", source: "profile", id: `team-shape-profile-${creator}` },
        visibility: index % 9 === 0 ? "draft" : "shared",
        lifecycleRevision: `activity-fixture-${index}`,
        ...(archived ? { archivedAt: updatedAt } : {}),
      });
      if (!archived) {
        liveKeys.push(key);
      }
    }
    return database;
  }, agent);
  committed.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
}
assert.equal(liveKeys.length, 18_000);
const { getSessionRowSelectionMetrics } = await import("../../src/infra/gateway-work-metrics.js");
const { startGatewayServer } = await import("../../src/gateway/server.ts");
const server = await startGatewayServer(port, {
  bind: "loopback",
  controlUiEnabled: false,
});
const peers: ReturnType<typeof createGatewayWsClient>[] = [];
const digest = createHash("sha256");
try {
  const profiles = [3, 11, 19].map(
    (profile, index) =>
      ({
        source: "activity",
        excludeDock: true,
        rowMode: "compact",
        archived: "all",
        includeGlobal: true,
        includeUnknown: true,
        includeDerivedTitles: true,
        limit: 100,
        includePeople: true,
        excludeSubagents: true,
        excludeSystem: true,
        includeActivitySummary: true,
        sortBy: "activity",
        involvingProfileId: `team-shape-profile-${profile}`,
        activeMinutes: [7, 15, 30][index]! * 1440,
      }) satisfies SessionsListParams,
  );
  const sidebar = {
    source: "sidebar",
    rowMode: "sidebar",
    sortBy: "activity",
    limit: 100,
  } satisfies SessionsListParams;
  const views = [
    ...Array.from({ length: 20 }, () => sidebar),
    ...(values.profiles ? profiles : []),
  ];
  for (const _ of views) {
    const peer = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
    peers.push(peer);
    await peer.waitOpen();
    const reply = await peer.request("connect", {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: { id: "gateway-client", version: "dev", platform: process.platform, mode: "backend" },
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
    });
    assert(reply.ok, JSON.stringify(reply.error));
  }
  async function rpc<T>(index: number, method: string, params: unknown) {
    const reply = await peers[index]!.request(method, params, 60_000, { retryStartup: true });
    assert(reply.ok, `${method}: ${JSON.stringify(reply.error)}`);
    return reply.payload as T;
  }
  const round = async () => {
    const results = await Promise.all(
      views.map(async (params, index) => {
        const start = performance.now();
        const result = await rpc<SessionsListResult>(index, "sessions.list", params);
        return { index, ms: performance.now() - start, result };
      }),
    );
    for (const { index, result } of results) {
      if (index >= 20) {
        digest.update(
          JSON.stringify({
            rows: result.sessions.map(({ key }) => key),
            totalCount: result.totalCount,
            hasMore: result.hasMore,
            people: result.people,
            peopleIncomplete: result.peopleIncomplete,
            peopleSessionCount: result.peopleSessionCount,
            owners: result.owners,
            involvingProfileId: result.involvingProfileId,
          }),
        );
      }
    }
    return results.map(({ index, ms }) => ({ index, ms }));
  };
  const measure = (samples: number[]) => {
    if (!samples.length) {
      return undefined;
    }
    const sorted = samples.toSorted((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
    return {
      count: sorted.length,
      min: sorted[0],
      median: percentile(0.5),
      p95: percentile(0.95),
      max: sorted.at(-1),
    };
  };
  const summarize = () =>
    Object.fromEntries(
      [...slices].map(([type, samples]) => [
        type,
        {
          selectMs: measure(samples.map(({ ms }) => ms)),
          builds: samples.reduce((sum, sample) => sum + sample.builds, 0),
          referenceRows: measure(samples.map(({ referenceRows }) => referenceRows)),
          filteredRows: measure(samples.map(({ filteredRows }) => filteredRows)),
          facetRows: measure(samples.map(({ facetRows }) => facetRows)),
          selectAndPresentMs: measure(requests.get(type) ?? []),
        },
      ]),
    );
  await round();
  const cold = summarize();
  slices.clear();
  requests.clear();
  const before = getSessionRowSelectionMetrics();
  const hostLoad = loadavg();
  const started = performance.now();
  const waitUntil = async (ms: number) => delay(Math.max(0, started + ms - performance.now()));
  const revisions = Math.floor((seconds * 350) / 60);
  const [elapsed, rounds] = await Promise.all([
    (async () => {
      for (let step = 0; step < revisions; step++) {
        await waitUntil((step * 60_000) / 350);
        const key = liveKeys[(step * 173) % liveKeys.length]!;
        await rpc(0, "sessions.patch", { key, label: `Synthetic edit ${step}` });
      }
      return performance.now() - started;
    })(),
    (async () => {
      const samples = [];
      for (let next = 5000; next <= seconds * 1000; next += 5000) {
        await waitUntil(next);
        samples.push(...(await round()));
      }
      return samples;
    })(),
  ]);
  process.stdout.write(
    `ACTIVITY_PROFILE_RESULT ${JSON.stringify({
      cold,
      warm: summarize(),
      hostLoad,
      revisions,
      revisionLoopMs: elapsed,
      digest: digest.digest("hex"),
      sidebarRpcMs: measure(rounds.filter(({ index }) => index < 20).map(({ ms }) => ms)),
      profileRpcMs: measure(rounds.filter(({ index }) => index >= 20).map(({ ms }) => ms)),
      before,
      after: getSessionRowSelectionMetrics(),
    })}\n`,
  );
} finally {
  for (const peer of peers) {
    peer.close();
  }
  await server.close();
}
