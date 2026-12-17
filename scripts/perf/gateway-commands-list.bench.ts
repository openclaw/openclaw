import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg, networkInterfaces } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, onTestFinished } from "vitest";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { isGatewayProtocolResponseError } from "../../src/gateway/client.ts";
import { loadOrCreateDeviceIdentity } from "../../src/infra/device-identity.ts";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.ts";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.ts";
import { readProcessRssMb, readProcessTreeCpuMs } from "../lib/gateway-bench-probes.ts";
import { summarizeBenchmarkDistribution } from "../lib/perf-duration-distribution.ts";

const key = "agent:main:main";
const params = { agentId: "main", sessionKey: key, includeArgs: true, scope: "text" };
const warmups = 2,
  warmSamples = 10;
const files = [
  "scripts/perf/gateway-commands-list.bench.ts",
  "scripts/perf/gateway-commands-list.vitest.config.ts",
];
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Client = Awaited<ReturnType<typeof acquireGatewayTestClient>>;
type Owner = Awaited<ReturnType<typeof createOpenClawTestInstance>>;
type Sample = {
  state: string;
  phase: string;
  elapsedMs: number;
  requests: number;
  responses: number;
  before: ReturnType<typeof resources>;
  after?: ReturnType<typeof resources>;
  connectionBefore: { hellos: number; closes: number };
  connectionAfter?: { hellos: number; closes: number };
  payload?: unknown;
  error?: unknown;
  inventory?: ReturnType<typeof inventory>;
};

function describeError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    ...(isGatewayProtocolResponseError(error)
      ? {
          code: error.gatewayCode,
          details: error.details,
          retryable: error.retryable,
          retryAfterMs: error.retryAfterMs,
          responsePayload: error.responsePayload,
        }
      : {}),
    ...(error instanceof AggregateError ? { errors: error.errors.map(describeError) } : {}),
  };
}

function resources(owner: Owner) {
  const rootPid = owner.child?.memoryRootPid ?? owner.child?.pid;
  return {
    rootPid,
    load: loadavg(),
    treeCpuMs: readProcessTreeCpuMs(rootPid),
    rootRssMb: readProcessRssMb(rootPid),
  };
}

function storage(owner: Owner) {
  const file = path.join(owner.stateDir, "agents/main/agent/openclaw-agent.sqlite");
  if (!existsSync(file)) {
    return { databaseExists: false, rows: [] };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_nodes'")
      .get();
    return {
      databaseExists: true,
      rows: table
        ? db
            .prepare(
              "SELECT session_key,current_session_id,entry_json FROM session_nodes ORDER BY session_key",
            )
            .all()
        : [],
    };
  } finally {
    db.close();
  }
}

function inventory(payload: unknown, personalName: string) {
  assert(isRecord(payload) && Array.isArray(payload.commands));
  const counts: Record<string, number> = { native: 0, skill: 0, plugin: 0 };
  const normalized = payload.commands.map((command: unknown) => {
    assert(
      isRecord(command) && typeof command.name === "string" && typeof command.source === "string",
    );
    counts[command.source] = (counts[command.source] ?? 0) + 1;
    return command.name === personalName
      ? {
          ...command,
          name: "SYNTHETIC_HARBOR_GUIDE",
          nativeName: command.nativeName ? "SYNTHETIC_HARBOR_GUIDE" : undefined,
          textAliases: ["/SYNTHETIC_HARBOR_GUIDE"],
        }
      : command;
  });
  return {
    count: normalized.length,
    counts,
    personal: normalized.some((command) => command.name === "SYNTHETIC_HARBOR_GUIDE"),
    digest: hash(JSON.stringify(normalized)),
  };
}

it("measures real command discovery before the first message", async () => {
  const output = process.env.PERF_OUTPUT;
  const revision = process.env.PERF_REVISION;
  const absentInventory = process.env.PERF_ABSENT_INVENTORY ?? "complete";
  assert(output && path.isAbsolute(output), "PERF_OUTPUT must be a new absolute directory");
  assert(
    revision && /^[a-f0-9]{40}$/.test(revision),
    "PERF_REVISION must be the full source commit",
  );
  assert(["complete", "missing-unsaved-skills"].includes(absentInventory));
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  assert.equal(git("rev-parse", "HEAD"), revision);
  assert.equal(
    git("status", "--porcelain", "--untracked-files=no"),
    "",
    "tracked source must be clean",
  );
  git("ls-files", "--error-unmatch", ...files);
  const build: unknown = JSON.parse(readFileSync("dist/build-info.json", "utf8"));
  assert(
    isRecord(build) && build.commit === revision,
    "fresh built Gateway must match PERF_REVISION",
  );
  assert.equal(process.platform, "linux");
  for (const name of [
    "OPENCLAW_BUNDLED_SKILLS_DIR",
    "OPENCLAW_BUNDLED_PLUGINS_DIR",
    "OPENCLAW_DISABLE_BUNDLED_PLUGINS",
  ]) {
    assert(!process.env[name], `${name} overrides the stock catalog`);
  }
  const network = {
    interfaces: networkInterfaces(),
    routes: readFileSync("/proc/net/route", "utf8"),
    routes6: readFileSync("/proc/net/ipv6_route", "utf8"),
  };
  assert(
    Object.values(network.interfaces)
      .flat()
      .every((item) => item?.internal),
  );
  assert.equal(network.routes.trim().split("\n").length, 1, "IPv4 egress is not allowed");
  assert(
    network.routes6
      .trim()
      .split("\n")
      .filter(Boolean)
      .every((line) => line.trim().split(/\s+/u).at(-1) === "lo"),
    "IPv6 egress is not allowed",
  );
  mkdirSync(output, { recursive: false, mode: 0o700 });
  const samples: Sample[] = [],
    errors: unknown[] = [],
    fixtures: Record<string, unknown>[] = [];
  const report = {
    format: "openclaw-commands-list-benchmark-v1",
    source: {
      revision,
      tree: git("rev-parse", "HEAD^{tree}"),
      build,
      hashes: Object.fromEntries(
        [...files, "dist/index.js"].map((file) => [file, hash(readFileSync(file))]),
      ),
    },
    network,
    runtime: process.version,
    params,
    absentInventory,
    warmups,
    warmSamples,
    boundaries:
      "First application RPC after helper-owned process restart/readiness and read-only authentication; startup discovery can overlap; OS caches not evicted",
    counters:
      "onSent logical sends and returned payload/protocol-error responses; not physical frames; retries/reconnects invalidate the run",
    resources:
      "ps process-tree CPU is coarse and includes overlapping work; RSS is root-process only; null is unavailable, not zero",
    samples,
    fixtures,
    errors,
    summary: {} as Record<string, unknown>,
  };
  const save = () =>
    writeFileSync(path.join(output, "measure.json"), JSON.stringify(report, null, 2));
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("benchmark interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  onTestFinished(() => {
    interrupt();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    save();
  });
  try {
    for (const state of ["absent", "pinned"]) {
      const proxyUrl =
        process.env.HTTPS_PROXY ??
        process.env.https_proxy ??
        process.env.HTTP_PROXY ??
        process.env.http_proxy;
      const owner = await createOpenClawTestInstance({
        name: `commands-list-${state}`,
        entrypoint: ["dist/index.js"],
        signal: abort.signal,
        config: proxyUrl ? { proxy: { proxyUrl } } : {},
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
        startTimeoutMs: 180_000,
        stopTimeoutMs: 15_000,
        gracefulShutdownTimeoutMs: 30_000,
      });
      const clients: Client[] = [];
      const fixture: Record<string, unknown> = { state, root: owner.state.root };
      fixtures.push(fixture);
      let before: ReturnType<typeof storage> | undefined;
      let cleaning: Promise<void> | undefined;
      let cleanupStarted = 0;
      const cleanup = () =>
        (cleaning ??= runQaGatewayFixture(
          async () => {
            cleanupStarted = performance.now();
          },
          ...clients.map((client) => () => client.stopAndWait({ timeoutMs: 5_000 })),
          async () => {
            await owner.stopGateway();
            if (before) {
              fixture.storageAfter = storage(owner);
              assert.deepEqual(fixture.storageAfter, before, "commands.list changed storage/pins");
            }
          },
          () => owner.cleanup(),
          () => {
            fixture.cleanupMs = performance.now() - cleanupStarted;
            fixture.stateRemoved = !existsSync(owner.state.root);
            writeFileSync(
              path.join(output, `${state}-gateway.log`),
              owner
                .logs()
                .replaceAll(owner.gatewayToken, "<synthetic-token>")
                .replaceAll(owner.hookToken, "<synthetic-hook-token>"),
            );
            save();
            assert.equal(fixture.stateRemoved, true, "instance cleanup incomplete; state retained");
          },
        ));
      onTestFinished(() => {
        interrupt();
        return cleanup();
      });
      await runQaGatewayFixture(async () => {
        assert.equal(owner.env.TMPDIR, process.env.TMPDIR, "TMPDIR must remain inherited");
        assert.equal(
          storage(owner).databaseExists,
          false,
          "fixture must start without a session database",
        );
        const identity = loadOrCreateDeviceIdentity({
          path: owner.state.path("perf-client", "client", "credentials.sqlite"),
        });
        const connect = async (readOnly: boolean) => {
          const observed: { hellos: number; closes: number; scopes?: string[]; methods: string[] } =
            { hellos: 0, closes: 0, methods: [] };
          const scopes = readOnly
            ? ["operator.read"]
            : ["operator.admin", "operator.read", "operator.write"];
          const client = await acquireGatewayTestClient(
            {
              url: owner.url,
              token: owner.gatewayToken,
              deviceIdentity: identity,
              clientName: "cli",
              clientVersion: "commands-list-benchmark",
              platform: "linux",
              mode: "cli",
              role: "operator",
              scopes,
              caps: [],
              sharedStateMode: "read-only",
              onEvent: () => {},
              onHelloOk: (hello) => {
                observed.hellos++;
                observed.scopes = hello.auth?.scopes;
              },
              onClose: () => {
                observed.closes++;
              },
              onRequestTiming: ({ method }) => {
                if (method !== "connect") {
                  observed.methods.push(method);
                }
              },
            },
            {
              signal: abort.signal,
              timeoutMs: 60_000,
              timeoutMessage: "commands-list authentication timeout",
              closeMessage: "commands-list client closed",
            },
          );
          clients.push(client);
          assert.deepEqual(observed.scopes, scopes);
          assert.deepEqual(
            observed.methods,
            [],
            "unexpected application RPC during authentication",
          );
          return { client, observed };
        };
        const setupStarted = performance.now();
        await owner.startGateway();
        const writer = await connect(false);
        const saved = await writer.client.request<unknown>(
          "skills.library.save",
          {
            expectedRevision: null,
            slug: "harbor-guide",
            content:
              "---\nname: harbor-guide\ndescription: Synthetic harbor planning guide.\n---\nHelp plan a quiet afternoon by the harbor.\n",
          },
          { timeoutMs: 60_000, signal: abort.signal },
        );
        assert(isRecord(saved) && saved.state === "published" && isRecord(saved.entry));
        const skill = saved.entry;
        assert(
          typeof skill.name === "string" &&
            typeof skill.skillId === "string" &&
            typeof skill.revision === "string",
        );
        assert.equal(skill.enabled, true);
        fixture.skill = skill;
        if (state === "pinned") {
          await writer.client.request(
            "sessions.create",
            { key, agentId: "main", label: "Harbor performance fixture" },
            { timeoutMs: 60_000, signal: abort.signal },
          );
        }
        await writer.client.stopAndWait({ timeoutMs: 5_000 });
        await owner.stopGateway();
        fixture.setupMs = performance.now() - setupStarted;
        before = storage(owner);
        fixture.storageBefore = before;
        assert.equal(before.rows.length, state === "pinned" ? 1 : 0);
        if (state === "absent") {
          assert.equal(before.databaseExists, false);
        } else {
          const row = before.rows[0];
          assert(row && row.session_key === key && typeof row.entry_json === "string");
          const entry: unknown = JSON.parse(row.entry_json);
          assert(isRecord(entry) && Array.isArray(entry.skillLibrarySelections));
          assert(
            entry.skillLibrarySelections.some(
              (pin: unknown) =>
                isRecord(pin) && pin.skillId === skill.skillId && pin.revision === skill.revision,
            ),
          );
        }
        const startup = performance.now();
        await owner.startGateway();
        fixture.startupMs = performance.now() - startup;
        fixture.readiness = owner.readiness;
        const auth = performance.now();
        const reader = await connect(true);
        fixture.authenticationMs = performance.now() - auth;
        fixture.scopes = reader.observed.scopes;
        const missing = state === "absent" && absentInventory === "missing-unsaved-skills";
        const expected = missing
          ? {
              count: 51,
              counts: { native: 47, skill: 0, plugin: 4 },
              personal: false,
              digest: "6e6ffecc40d3b80cfebdeac22c7bce4e26c748eab3895b9d43f8fc95383b9599",
            }
          : {
              count: 76,
              counts: { native: 47, skill: 25, plugin: 4 },
              personal: true,
              digest: "0a1af5bacb592624cdf4c596c367628744a897fdd3d53738c383801ec28b9e8e",
            };
        fixture.expected = expected;
        fixture.correctness = missing
          ? "Known incorrect baseline: unequal output, not a like-for-like speedup"
          : "Complete catalog required";
        for (const phase of [
          "cold",
          ...Array<string>(warmups).fill("warmup"),
          ...Array<string>(warmSamples).fill("warm"),
        ]) {
          abort.signal.throwIfAborted();
          const sample: Sample = {
            state,
            phase,
            elapsedMs: 0,
            requests: 0,
            responses: 0,
            before: resources(owner),
            connectionBefore: { hellos: reader.observed.hellos, closes: reader.observed.closes },
          };
          samples.push(sample);
          const started = performance.now();
          try {
            try {
              sample.payload = await reader.client.request<unknown>("commands.list", params, {
                timeoutMs: 60_000,
                signal: abort.signal,
                onSent: () => {
                  if (++sample.requests > 1) {
                    abort.abort(new Error("commands.list retried"));
                  }
                },
              });
              sample.responses++;
            } catch (error) {
              if (isGatewayProtocolResponseError(error)) {
                sample.responses++;
              }
              throw error;
            } finally {
              sample.elapsedMs = performance.now() - started;
              sample.connectionAfter = {
                hellos: reader.observed.hellos,
                closes: reader.observed.closes,
              };
              sample.after = resources(owner);
            }
            sample.inventory = inventory(sample.payload, skill.name);
            assert.equal(sample.requests, 1);
            assert.equal(sample.responses, 1);
            assert(reader.client.connected);
            assert.deepEqual(
              sample.connectionAfter,
              sample.connectionBefore,
              "measurement reconnected",
            );
            assert.deepEqual(
              sample.inventory,
              expected,
              "command inventory differs from predeclared expectation",
            );
          } catch (error) {
            sample.error = describeError(error);
            throw error;
          } finally {
            save();
          }
        }
      }, cleanup);
    }
  } catch (error) {
    errors.push(describeError(error));
    throw error;
  } finally {
    for (const state of ["absent", "pinned"]) {
      report.summary[state] = Object.fromEntries(
        ["cold", "warmup", "warm"].map((phase) => {
          const rows = samples.filter((sample) => sample.state === state && sample.phase === phase);
          return [
            phase,
            {
              samples: rows.length,
              excluded: phase === "warmup",
              errors: rows.filter((row) => row.error !== undefined).length,
              requests: rows.reduce((sum, row) => sum + row.requests, 0),
              responses: rows.reduce((sum, row) => sum + row.responses, 0),
              latency: rows.length
                ? summarizeBenchmarkDistribution(rows.map((row) => row.elapsedMs))
                : null,
            },
          ];
        }),
      );
    }
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    save();
  }
}, 1_800_000);
