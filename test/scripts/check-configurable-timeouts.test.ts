import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, relative } from "node:path/posix";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { findNewFixedTimeouts } from "../../scripts/check-configurable-timeouts.mts";
import * as nativeTypeScript from "../../scripts/lib/native-typescript.mts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function timeoutFixture() {
  const root = tempDirs.make("openclaw-timeout-check-");
  const { write } = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  git("init");
  return { root, write, git };
}

const gatewayJob = (module: string, ...durations: number[]) =>
  [
    `import { callGateway } from "${module}";`,
    "export async function runJob(method, params) {",
    "  const request = { method, params };",
    ...durations.map((ms) => `  await callGateway({ ...request, timeoutMs: ${ms} });`),
    "  return request;",
    "}",
    "",
  ].join("\n");

it.each([
  [
    "moved import",
    "src/tasks/job.ts",
    "src/tasks/nested/job.ts",
    gatewayJob("../gateway/call.js", 5000),
    gatewayJob("../../gateway/call.js", 5000),
    [],
  ],
  [
    "changed literal",
    "src/tasks/job.ts",
    "src/tasks/nested/job.ts",
    gatewayJob("../gateway/call.js", 5000, 6000),
    gatewayJob("../../gateway/call.js", 5000, 7000),
    ["5 fixed timeoutMs: 7000"],
  ],
  [
    "added occurrence",
    "src/tasks/job.ts",
    "src/tasks/nested/job.ts",
    gatewayJob("../gateway/call.js", 5000),
    gatewayJob("../../gateway/call.js", 5000, 5000),
    ["5 fixed timeoutMs: 5000"],
  ],
  [
    "changed import owner",
    "src/tasks/nested/job.ts",
    "src/tasks/job.ts",
    gatewayJob("../gateway/call.js", 5000),
    gatewayJob("../gateway/call.js", 5000),
    ["4 fixed timeoutMs: 5000"],
  ],
  [
    "test becomes production",
    "src/tasks/job.test.ts",
    "src/tasks/job.ts",
    "AbortSignal.timeout(5000)\nfetch(url, {signal: AbortSignal.timeout(6000)});",
    "AbortSignal.timeout(5000)\nfetch(url, {signal: AbortSignal.timeout(6000)});",
    ["2 fixed AbortSignal.timeout: 6000"],
    ["1 fixed AbortSignal.timeout: 5000"],
  ],
  [
    "JSX becomes an expression",
    "src/tasks/job.tsx",
    "src/tasks/job.ts",
    "const value = <Result>request; AbortSignal.timeout(5000);\nfetch(url, {signal: AbortSignal.timeout(6000)});",
    "const value = <Result>request; AbortSignal.timeout(5000);\nfetch(url, {signal: AbortSignal.timeout(6000)});",
    ["2 fixed AbortSignal.timeout: 6000"],
    ["1 fixed AbortSignal.timeout: 5000"],
  ],
  [
    "Python becomes shell",
    "scripts/job.py",
    "scripts/job.sh",
    "curl --max-time=30 example.test",
    "curl --max-time=30 example.test",
    ["1 fixed --max-time=30"],
  ],
  [
    "shell becomes Dockerfile",
    "scripts/job.sh",
    "Dockerfile",
    "RUN curl --max-time=30 example.test",
    "RUN curl --max-time=30 example.test",
    ["1 fixed --max-time=30"],
  ],
  [
    "Dockerfile becomes shell",
    "Dockerfile",
    "scripts/job.sh",
    "curl --max-time=30 example.test",
    "curl --max-time=30 example.test",
    ["1 fixed --max-time=30"],
  ],
] as const)(
  "compares a detected rename at its original and current paths: %s",
  async (_scenario, previous, file, before, after, expected, advice: readonly string[] = []) => {
    const { root, write, git } = timeoutFixture();
    write(previous, before);
    git("add", ".");
    git("commit", "-m", "base");
    git("rm", previous);
    write(file, after);
    git("add", ".");
    expect(git("diff", "--find-renames", "--name-status", "HEAD").trim().split("\t")).toEqual([
      expect.stringMatching(/^R\d+$/u),
      previous,
      file,
    ]);
    const warnings: string[] = [];
    expect(
      await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) => warnings.push(message)),
    ).toEqual(expected.map((hit) => file + ":" + hit));
    expect(warnings).toEqual(advice.map((hit) => file + ":" + hit));
  },
);

it("ratchets the resident launcher separately from calls in its generator", async () => {
  const { root, write, git } = timeoutFixture();
  const file = "src/update/launcher.ts";
  const call = (ms: number) => `spawnSync(cmd, [], { timeout: ${ms} });`;
  const generator = (...calls: string[]) =>
    [
      'import { spawnSync } from "node:child_process";',
      "const UNSIGNED_LAUNCHER = String.raw`#!/usr/bin/env node",
      'import { spawnSync } from "node:child_process";',
      "const budget = ${TRIAL_BUDGET_MS\n};",
      "${LINK_SOURCE}",
      ...calls,
      "`;",
      'const LAUNCHER_SOURCE = UNSIGNED_LAUNCHER.replace("\\n", digest);',
    ].join("\n");
  write(file, generator(call(10), call(20), call(30)) + "\n" + call(40));
  git("add", ".");
  git("commit", "-m", "base");
  const revised = generator(
    "setTimeout(restart, 5000);",
    call(10),
    call(21),
    call(10),
    call(40),
    call(15000),
  );
  write(file, revised + "\n" + call(30));
  write("src/update/other.ts", revised);
  const warnings: string[] = [];
  expect(
    await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) => warnings.push(message)),
  ).toEqual([
    file + ":15 fixed timeout: 30",
    file + ":9 fixed timeout: 21",
    file + ":10 fixed timeout: 10",
    file + ":11 fixed timeout: 40",
    file + ":12 fixed timeout: 15000",
  ]);
  expect(warnings).toEqual([]);
});

it("accepts a serialized launcher message without hiding changes to its deadline", async () => {
  const { root, write, git } = timeoutFixture();
  const file = "src/update/launcher.ts";
  const generator = (message: string, ms: number) =>
    [
      'const STARTUP_MESSAGE = "starting";',
      "const UNSIGNED_LAUNCHER = String.raw`",
      'import { spawnSync } from "node:child_process";',
      `console.log(${message});`,
      `spawnSync(cmd, { timeout: ${ms} });\`;`,
      'const LAUNCHER_SOURCE = UNSIGNED_LAUNCHER.replace("\\n", digest);',
    ].join("\n");
  write(file, generator('"starting"', 15000));
  git("add", ".");
  git("commit", "-m", "base launcher");
  const message = "${JSON.stringify(STARTUP_MESSAGE)}";
  write(file, generator(message, 15000));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
  write(file, generator(message, 16000));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([
    file + ":5 fixed timeout: 16000",
  ]);
});

it("only reads the linked raw launcher and rejects unknown substitutions without executing them", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const file = "src/update/launcher.ts";
  const launcher = [
    "const UNSIGNED_LAUNCHER = String.raw`",
    'import { spawnSync } from "node:child_process";',
    "spawnSync(cmd, { timeout: 15000 });`;",
    'const LAUNCHER_SOURCE = UNSIGNED_LAUNCHER.replace("\\n", digest);',
  ].join("\n");
  const check = (text: string) => {
    write(file, text);
    return findNewFixedTimeouts(root, ["--base", "HEAD"]);
  };
  expect(await check(launcher)).toEqual([file + ":3 fixed timeout: 15000"]);
  const grouped = launcher
    .replace("String.raw", "(String.raw)")
    .replace("UNSIGNED_LAUNCHER.replace", "((UNSIGNED_LAUNCHER).replace")
    .replace("digest);", "digest));");
  expect(await check(grouped)).toEqual([file + ":3 fixed timeout: 15000"]);
  for (const value of ["15000", "15 * 1000"]) {
    const declared = `const GATEWAY_SERVICE_STOP_TIMEOUT_MS = ${value};\n`;
    expect(
      await check(declared + launcher.replace("15000", "${GATEWAY_SERVICE_STOP_TIMEOUT_MS}")),
    ).toEqual([file + ":4 fixed timeout: 15000"]);
  }
  expect(await check("const String = custom;\n" + launcher)).toEqual([]);
  expect(await check(launcher.replace("UNSIGNED_LAUNCHER.replace", "example.replace"))).toEqual([]);
  expect(await check(launcher.replace("15000", "${makeCode()}"))).toEqual([
    file + ":3 unsupported launcher interpolation",
  ]);
});

const execOwner = "src/process/exec.ts";
const execDefault = (value: string) =>
  "export async function runExec(file, args, opts = " + value + ") { return perform(opts); }";

it.each([
  ["numeric", execOwner, "", execDefault("10_000"), ["1 fixed runExec default: 10000"]],
  [
    "changed constant",
    execOwner,
    "const ms=1000;\n" + execDefault("ms"),
    "const ms=3000;\n" + execDefault("ms"),
    ["2 fixed runExec default: 3000"],
  ],
  [
    "options",
    execOwner,
    "",
    execDefault("{ maxBuffer: 100, timeoutMs: 5000 }"),
    ["1 fixed runExec default timeoutMs: 5000"],
  ],
  [
    "named bag",
    execOwner,
    "",
    "const defaults = {timeoutMs: 800};\n" + execDefault("defaults"),
    ["1 fixed runExec default timeoutMs: 800"],
  ],
  [
    "changed call into default",
    execOwner,
    'import {runExec as call} from "openclaw"; call(file,args,1000);',
    execDefault("1000"),
    ["1 fixed runExec default: 1000"],
  ],
  [
    "runner slot",
    "src/process/exec-runner.ts",
    "",
    "export function runCommandWithTimeout(args, opts = {noOutputTimeoutMs: 400}) {return invoke(args,opts);}",
    ["1 fixed runCommandWithTimeout default noOutputTimeoutMs: 400"],
  ],
  ["inherited", execOwner, execDefault("1000"), "\n" + execDefault("1000"), []],
  ["setting", execOwner, "", execDefault('resolveTimeoutMs("process.run-exec", 10000)'), []],
  ["empty", execOwner, "", execDefault("{}"), []],
  ["unrelated fields", execOwner, "", execDefault("{maxBuffer: 1000, noOutputTimeoutMs: 45}"), []],
  ["overridden field", execOwner, "", execDefault("{...{timeoutMs: 400},timeoutMs: input}"), []],
  ["other slot", execOwner, "", "export function runExec(file, args=10, opts={}) {}", []],
  ["other owner", "src/other.ts", "", execDefault("10000"), []],
  ["nested", execOwner, "", "function factory() { function runExec(file, args, opts=300) {} }", []],
  ["unrelated export", execOwner, "", execDefault("10000").replace("runExec", "metrics"), []],
] as const)(
  "ratchets execution parameter defaults: %s",
  async (_name, file, before, after, hits) => {
    const { root, write, git } = timeoutFixture();
    write(file, before);
    git("add", ".");
    git("commit", "-m", "base");
    write(file, after);
    git("add", ".");
    const warnings: string[] = [];
    expect(
      await findNewFixedTimeouts(root, ["--staged", "--base", "HEAD"], (message) =>
        warnings.push(message),
      ),
    ).toEqual(hits.map((hit) => file + ":" + hit));
    expect(warnings).toEqual([]);
  },
);

const censusOwner = "src/process/supervisor/service-child-group-ownership.ts";
const brokerCleanup = "src/process/spawn-broker/cleanup.ts";
const censusImport =
  'import { readProcessGroupMembers as rows, readLinuxProcessGroupMembersAsync as scan } from "../supervisor/service-child-group-ownership.js";';
const confirmation = (delta: string) => [
  'const end = performance.now() + resolveTimeoutMs("process.graceful-cancel", 5000);',
  "const deadline = end + " + delta + ";",
  'for (;;) { if (performance.now() >= deadline) { throw Error("timeout"); } await delay(50); }',
];

it.each([
  [
    "positional process scans",
    brokerCleanup,
    [],
    [
      censusImport,
      "const snapshot = [...rows(1000)];",
      "for await (const row of scan(1_500)) use(row);",
    ],
    ["2 fixed rows: 1000", "3 fixed scan: 1500"],
  ],
  [
    "own reader",
    censusOwner,
    [],
    [
      "export function* readProcessGroupMembers(timeoutMs) {}",
      "for (const member of readProcessGroupMembers(900)) use(member);",
    ],
    ["2 fixed readProcessGroupMembers: 900"],
  ],
  [
    "Darwin descendant census materialized by Array.from",
    censusOwner,
    [],
    [
      'import { readDarwinProcessCensus } from "../darwin-process-inspection.js";',
      "Array.from(readDarwinProcessCensus(1500, [...seen]), row => row.pid);",
      "function shadow(Array) { return Array.from(readDarwinProcessCensus(2000, [...seen])); }",
      "function other(readDarwinProcessCensus) { return Array.from(readDarwinProcessCensus(3000)); }",
      "Array.from(other, readDarwinProcessCensus(4000));",
      "readDarwinProcessCensus(5000, [...seen]);",
    ],
    ["2 fixed readDarwinProcessCensus: 1500"],
  ],
  [
    "replaced Array.from does not consume a Darwin census",
    censusOwner,
    [],
    [
      'import { readDarwinProcessCensus } from "../darwin-process-inspection.js";',
      "Array.from = () => [];",
      "Array.from(readDarwinProcessCensus(1500, [...seen]));",
    ],
    [],
  ],
  [
    "changed confirmation",
    brokerCleanup,
    confirmation("2000"),
    confirmation("3000"),
    ["2 fixed cleanup deadline: 3000"],
  ],
  [
    "new fixed confirmation",
    brokerCleanup,
    [],
    confirmation("2 * 1000"),
    ["2 fixed cleanup deadline: 2 * 1000"],
  ],
  [
    "explicit confirmation and native census",
    brokerCleanup,
    [],
    [
      'import { waitForCommandProcessGroupExit as wait } from "../exec-spawn.js";',
      'import { readWindowsProcessCensus } from "../../infra/windows-process-census.js";',
      'import { readDarwinProcessCensus } from "../darwin-process-inspection.js";',
      "await wait(pid, check, 4000);",
      "readWindowsProcessCensus(15000);",
      "for (const row of readDarwinProcessCensus(500)) use(row);",
    ],
    [
      "4 fixed wait: 4000",
      "5 fixed readWindowsProcessCensus: 15000",
      "6 fixed readDarwinProcessCensus: 500",
    ],
  ],
  [
    "changed constant consumed by a returning loop",
    "src/process/exec-termination.ts",
    [
      "const limit = 1000;",
      "const anchor = performance.now() + grace;",
      "while (active()) { if (performance.now() >= anchor + limit) return; }",
    ],
    [
      "const limit = 2000;",
      "const anchor = performance.now() + grace;",
      "while (active()) { if (performance.now() >= anchor + limit) return; }",
    ],
    ["3 fixed cleanup deadline: 2000"],
  ],
  [
    "dynamic budgets",
    brokerCleanup,
    [],
    [
      censusImport,
      "for(const row of rows(remaining)) use(row);",
      "for await(const row of scan()) use(row);",
      ...confirmation('resolveTimeoutMs("process.cleanup",2000)'),
    ],
    [],
  ],
  [
    "no consumed deadline",
    brokerCleanup,
    [],
    [
      censusImport,
      "const ignored = rows(1000);",
      'if (performance.now() >= 50) { throw Error("startup policy"); }',
      "const end = performance.now() + grace; const deadline = end + 2000;",
      "for (;;) { if(performance.now() >= deadline) report(); await delay(50); }",
    ],
    [],
  ],
  [
    "wrong reader, PID and clock",
    brokerCleanup,
    [],
    [
      censusImport.replace("../supervisor/", "../unrelated/"),
      "for (const row of rows(1000)) use(row);",
      'import { readLinuxProcessGroupMemberAsync as read } from "../supervisor/service-child-group-ownership.js";',
      "await read(1000);",
      "async function check(performance) {",
      ...confirmation("2000"),
      "}",
    ],
    [],
  ],
] as const)("ratchets process waits: %s", async (_name, file, before, after, expected) => {
  const { root, write, git } = timeoutFixture();
  write(file, before.join("\n"));
  git("add", ".");
  git("commit", "-m", "base");
  write(file, after.join("\n"));
  git("add", ".");
  const warnings: string[] = [];
  expect(
    await findNewFixedTimeouts(root, ["--staged", "--base", "HEAD"], (m) => warnings.push(m)),
  ).toEqual(expected.map((hit) => file + ":" + hit));
  expect(warnings).toEqual([]);
});

const usageOwner = "src/infra/session-cost-usage-cache-runtime.ts";
const clockImport = 'import { monotonicDeadlineAfter as at } from "../shared/monotonic-time.js";';
const usageWait = (ms: string) => [
  clockImport,
  `const WAIT = ${ms};`,
  "export function createUsageCostPublicationDeadline() { return at(WAIT); }",
  "export function loadCapturedSessionCostSummariesFromCache(params, worker) {}",
  "loadCapturedSessionCostSummariesFromCache({ ...params, maxPublicationWaitMs: WAIT }, worker);",
];
const usageCall =
  'import { loadSessionCostSummariesFromCache as read, loadSessionCostSummary as report } from "../infra/session-cost-usage.js";';

it.each([
  [
    "changed shared duration",
    usageOwner,
    usageWait("10000"),
    usageWait("12000"),
    ["3 fixed monotonicDeadlineAfter: 12000", "5 fixed maxPublicationWaitMs: 12000"],
  ],
  ["moved duration", usageOwner, usageWait("10000"), ["", ...usageWait("10000")], []],
  [
    "duplicate wait",
    usageOwner,
    usageWait("20"),
    [
      ...usageWait("20"),
      "loadCapturedSessionCostSummariesFromCache({ maxPublicationWaitMs: 20 }, worker);",
    ],
    ["6 fixed maxPublicationWaitMs: 20"],
  ],
  [
    "shared helper",
    usageOwner,
    [],
    [
      clockImport,
      "function usageReportRefreshWaitMs() { return 5 * 1000; }",
      "export function createUsageCostPublicationDeadline() { return at(usageReportRefreshWaitMs()); }",
    ],
    ["2 fixed monotonicDeadlineAfter: 5 * 1000"],
  ],
  [
    "effective reader arguments",
    "src/jobs/usage.ts",
    [],
    [
      usageCall,
      clockImport,
      "const ms = 2000;",
      "const deadline = at(ms);",
      "report({ publicationDeadline: deadline });",
      "const fixed = { maxPublicationWaitMs: ms };",
      "read({ ...fixed });",
      "read({ ...fixed, maxPublicationWaitMs: remaining });",
    ],
    ["6 fixed maxPublicationWaitMs: 2000", "4 fixed monotonicDeadlineAfter: 2000"],
  ],
  [
    "additional reader of one timestamp",
    "src/jobs/usage.ts",
    [usageCall, clockImport, "const end = at(40); report({publicationDeadline: end});"],
    [
      usageCall,
      clockImport,
      "const end = at(40); report({publicationDeadline: end}); report({publicationDeadline: end});",
    ],
    ["3 fixed monotonicDeadlineAfter: 40"],
  ],
  [
    "positional publication wait",
    usageOwner,
    [],
    [
      clockImport,
      'import { monotonicNow as now } from "../shared/monotonic-time.js";',
      "function waitForUsageCostPublication(publication, limit, signal) {}",
      "const end = at(200);",
      "waitForUsageCostPublication(result, Math.max(0, end - now()), signal);",
      "waitForUsageCostPublication(result, 81, signal);",
      "waitForUsageCostPublication(result, Infinity, signal);",
      "waitForUsageCostPublication(...args, 17, signal);",
      "function skip(waitForUsageCostPublication) { waitForUsageCostPublication(result, 45, signal); }",
    ],
    ["6 fixed maxPublicationWaitMs: 81", "4 fixed monotonicDeadlineAfter: 200"],
  ],
  [
    "local slot",
    usageOwner,
    [],
    [
      "function flushPendingUsageCostRefresh(worker, losses, options) {}",
      "flushPendingUsageCostRefresh({ maxPublicationWaitMs: 30 }, losses, { maxPublicationWaitMs: 40 });",
      "function shadow(flushPendingUsageCostRefresh) { flushPendingUsageCostRefresh(a, b, { maxPublicationWaitMs: 50 }); }",
    ],
    ["2 fixed maxPublicationWaitMs: 40"],
  ],
  [
    "remaining time reaches the reader",
    usageOwner,
    [],
    [
      clockImport,
      'import { monotonicNow as now } from "../shared/monotonic-time.js";',
      "function flushPendingUsageCostRefresh(worker, losses, options) {}",
      "const deadline = params.publicationDeadline ?? at(4000);",
      "const remaining = () => Math.max(0, deadline - now());",
      "flushPendingUsageCostRefresh(worker, losses, { maxPublicationWaitMs: remaining() });",
      "flushPendingUsageCostRefresh(worker, losses, { maxPublicationWaitMs: remaining() });",
      "const retryAt = at(7000);",
      "schedule(Math.max(0, retryAt - now()));",
    ],
    ["4 fixed monotonicDeadlineAfter: 4000"],
  ],
  [
    "only effective options with known argument positions",
    "src/jobs/usage.ts",
    [],
    [
      usageCall,
      clockImport,
      'import { loadCostUsageSummaryFromCache as cached, runUsageReportAfterRefresh as run } from "../infra/session-cost-usage-cache-runtime.js";',
      "const options = { maxPublicationWaitMs: 10 }; delete options.maxPublicationWaitMs; read(options);",
      "run(...args, { publicationDeadline: at(20) }, callback);",
      "run(prepared, { publicationDeadline: at(30) }, callback);",
      "cached({ requestRefresh: false, publicationDeadline: at(40) });",
      "cached({ publicationDeadline: at(50) });",
      "const stale = { publicationDeadline: at(60) }; stale.requestRefresh = false; cached(stale);",
      "const uncertain = { maxPublicationWaitMs: 70 }; uncertain[field] = budget; read(uncertain);",
    ],
    ["6 fixed monotonicDeadlineAfter: 30", "8 fixed monotonicDeadlineAfter: 50"],
  ],
  [
    "unrelated clocks and data",
    "src/jobs/usage.ts",
    [],
    [
      usageCall,
      clockImport,
      "const cache = { expiresAt: at(1000), maxPublicationWaitMs: 30 };",
      "retry.next = at(2000); lease.validUntil = at(3000); schedule(at(4000));",
      "report({ publicationDeadline: at(5000), ...options });",
      "function local(read, at) { read({ maxPublicationWaitMs: 50 }); report({ publicationDeadline: at(5000) }); }",
      "function createUsageCostPublicationDeadline() { return at(5000); }",
    ],
    [],
  ],
  [
    "caller budgets and sentinels",
    "src/jobs/usage.ts",
    [],
    [
      usageCall,
      clockImport,
      "read({ maxPublicationWaitMs: 0 }); read({ maxPublicationWaitMs: Infinity });",
      'read({ maxPublicationWaitMs: resolveTimeoutMs("read", 3000) });',
      "report({ publicationDeadline: at(Math.min(2147000000, remaining)) });",
      "report({ publicationDeadline: deadline }); report({ publicationDeadline: 0 });",
      "read({ maxPublicationWaitMs: Math.max(0, deadline - now()) });",
    ],
    [],
  ],
  [
    "awaiting two reads with the same options",
    "src/jobs/usage.ts",
    [usageCall, "const opts = { ...params, maxPublicationWaitMs: 40 };", "await read(opts);"],
    [
      usageCall,
      "const opts = { ...params, maxPublicationWaitMs: 40 };",
      "await read(opts); await read(opts);",
    ],
    ["2 fixed maxPublicationWaitMs: 40"],
  ],
  [
    "omitted versus disabled refresh",
    "src/jobs/usage.ts",
    [],
    [
      clockImport,
      'import { loadCostUsageSummaryFromCache as cached } from "../infra/session-cost-usage.js";',
      "function skip(p: {requestRefresh: false}) { cached({ ...p, publicationDeadline: at(10) }); }",
      "cached({ requestRefresh: undefined, publicationDeadline: at(20) });",
      "cached({ ...params, requestRefresh: true, publicationDeadline: at(30) });",
      "function enabled(p: {requestRefresh: true}) { cached({ ...p, publicationDeadline: at(40) }); }",
      "function maybe(p: {} | {requestRefresh: false}) { cached({ ...p, publicationDeadline: at(50) }); }",
      'function active(p: {kind:"default"} | {kind:"refresh", requestRefresh:true}) { cached({ ...p, publicationDeadline: at(60) }); }',
      'function optional(p: {kind:"default"} | {kind:"cached", requestRefresh:false}) { cached({ ...p, publicationDeadline: at(70) }); }',
      'function open(p: {kind:"default"; [key:string]:unknown} | {kind:"refresh"; requestRefresh:true}) { cached({ ...p, publicationDeadline: at(80) }); }',
      "function forced(p: Record<string,unknown>) { cached({ ...p, requestRefresh:true, publicationDeadline: at(90) }); }",
      "function dictionary(p: Record<string,unknown>) { cached({ ...p, publicationDeadline: at(100) }); }",
    ],
    [
      "4 fixed monotonicDeadlineAfter: 20",
      "5 fixed monotonicDeadlineAfter: 30",
      "6 fixed monotonicDeadlineAfter: 40",
      "8 fixed monotonicDeadlineAfter: 60",
      "11 fixed monotonicDeadlineAfter: 90",
    ],
  ],
  [
    "named disabled publication wait",
    "src/jobs/usage.ts",
    [],
    [usageCall, "const OFF = 0;", "read({maxPublicationWaitMs: Math.min(OFF, 5000)});"],
    [],
  ],
  [
    "wrong modules",
    "src/jobs/usage.ts",
    [],
    [
      usageCall.replace("../infra/", "./"),
      clockImport.replace("../shared/", "./"),
      "read({ maxPublicationWaitMs: 3000 }); report({ publicationDeadline: at(1000) });",
    ],
    [],
  ],
] as const)(
  "ratchets cost publication waits: %s",
  async (_scenario, file, before, after, expected) => {
    const { root, write, git } = timeoutFixture();
    write(file, before.join("\n"));
    git("add", ".");
    git("commit", "-m", "base");
    write(file, after.join("\n"));
    git("add", ".");
    const warnings: string[] = [];
    expect(
      await findNewFixedTimeouts(root, ["--staged", "--base", "HEAD"], (message) =>
        warnings.push(message),
      ),
    ).toEqual(expected.map((hit) => file + ":" + hit));
    expect(warnings).toEqual([]);
  },
);

it("compares imported deadline calls by owner, amount and severity, not local spelling", async () => {
  const { root, write, git } = timeoutFixture();
  const owned = "src/process/owned-stdio.ts";
  const moved = "src/process/stdio-cleanup.ts";
  const cleanup = [
    'import { settlesWithin } from "../shared/settle-within.js";',
    "export async function finishCleanup(startupCleanup) {",
    "  const cleanup = (await settlesWithin(startupCleanup, 5_000))",
    "    ? await startupCleanup",
    '    : { failure: new Error("stdio startup cleanup did not settle within 5s") };',
    "  return cleanup;",
    "}",
    "",
  ].join("\n");
  const aliased = cleanup
    .replace("{ settlesWithin }", "{ settlesWithin as wait }")
    .replace("await settlesWithin(", "await wait(");
  const race = (owner: string, ms: number) =>
    `import { raceWithTimeout as run } from "${owner}";\nrun(job, ${ms});`;
  const timer = (binding: string, owner: string, name: string, callback = "() => gate.abort()") =>
    `import { ${binding} as ${name} } from "${owner}";\nconst gate = new AbortController();\n${name}(${callback}, 5000);`;
  const promiseTimer = (name: string) =>
    `import * as ${name} from "node:timers/promises";\nawait ${name}.setTimeout(5000);`;
  const indirectPause = (name: string) =>
    `import timers from "node:timers/promises";\nconst ${name} = timers.setTimeout;\nawait ${name}(5000);`;
  const cases = [
    ["amount", race("@openclaw/retry", 5000), race("@openclaw/retry", 6000)],
    ...[
      ["scalar", "runCommandWithTimeout", "exec-runner", "argv,5000"],
      ["options", "runCommandWithTimeout", "exec-runner", "argv,{timeoutMs:5000}"],
      ["spawn", "spawnCommand", "exec-spawn", "argv,{timeout:5000}"],
    ].map(
      ([name, op, source, args]) =>
        [
          "reexport-" + name,
          `import {${op} as original} from "./process/${source}.js";original(${args});`,
          `import {${op} as alias} from "./process/exec.js";alias(${args});`,
        ] as const,
    ),
    [
      "equal-branches",
      race("@openclaw/retry", 5000),
      race("@openclaw/retry", 5000).replace("5000", "flag ? 5000 : 5000"),
    ],
    [
      "second-use",
      race("@openclaw/retry", 5000),
      race("@openclaw/retry", 5000) + "\nrun(job, flag ? 5000 : configured);",
    ],
    ["owner", race("@openclaw/retry", 5000), race("openclaw/plugin-sdk/time-runtime", 5000)],
    [
      "promoted",
      'import { settlesWithin } from "./metrics.js";\nsettlesWithin(job, 5000);',
      'import { settlesWithin } from "./shared/settle-within.js";\nsettlesWithin(job, 5000);',
    ],
    ...(
      [
        [
          "node-timer",
          timer("setTimeout", "node:timers", "arm"),
          timer("setTimeout", "timers", "schedule"),
        ],
        [
          "safe-timer",
          timer("setSafeTimeout", "./utils/timer-delay.js", "arm"),
          timer("setSafeTimeout", "./utils/timer-delay.js", "schedule"),
        ],
        [
          "timer-severity",
          timer("setTimeout", "node:timers", "arm", "onTimeout"),
          timer("setTimeout", "node:timers", "arm"),
        ],
      ] as const
    ).flatMap(
      ([name, before, after]) =>
        [
          [name, before, after],
          [
            name + "-connected",
            before + "\nfetch(url, { signal: gate.signal });",
            after + "\nfetch(url, { signal: gate.signal });",
          ],
        ] as const,
    ),
    ["promise-timer", promiseTimer("timers"), promiseTimer("clock")],
    ["indirect-pause", indirectPause("pause"), indirectPause("sleep")],
    [
      "promise-amount",
      'import { setTimeout as pause } from "node:timers/promises";\nawait pause(5000);',
      'import { setTimeout as sleep } from "node:timers/promises";\nawait sleep(6000);',
    ],
  ] as const;
  write(owned, cleanup);
  for (const [name, before] of cases) {
    write(`src/${name}.ts`, before);
  }
  git("add", ".");
  git("commit", "-m", "base");

  write(owned, aliased);
  git("add", owned);
  const advisories: string[] = [];
  const warn = (message: string) => advisories.push(message);
  expect.soft(await findNewFixedTimeouts(root, ["--staged"], warn)).toEqual([]);
  expect.soft(advisories).toEqual([]);

  git("mv", owned, moved);
  write(moved, aliased + "export const extra = (job) => wait(job, 5000);");
  for (const [name, , after] of cases) {
    write(`src/${name}.ts`, after);
  }
  expect(git("diff", "--find-renames", "--name-status", "HEAD", "--", owned, moved).trim()).toMatch(
    /^R\d+\tsrc\/process\/owned-stdio\.ts\tsrc\/process\/stdio-cleanup\.ts$/u,
  );
  advisories.length = 0;
  expect
    .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"], warn))
    .toEqual([
      "src/amount.ts:2 fixed run: 6000",
      "src/owner.ts:2 fixed run: 5000",
      "src/process/stdio-cleanup.ts:8 fixed wait: 5000",
      "src/promoted.ts:2 fixed settlesWithin: 5000",
      "src/second-use.ts:3 fixed run: 5000",
      "src/timer-severity-connected.ts:3 fixed arm: 5000",
    ]);
  expect(advisories).toEqual(["src/promise-amount.ts:2 fixed sleep: 6000"]);
});

it("follows reachable duration branches only at a deadline consumer", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const branches = [
    ["flag ? 5100 : ms", [5100], []],
    ["ms == null ? 5200 : ms", [], [5200]],
    ["ms != null ? 5300 : ms", [5300], []],
    ["flag ? (ms == null ? 5400 : ms) : 5500", [5500], [5400]],
    ["false ? 5600 : ms", [], []],
    ["ms ?? 5700", [], []],
    ["cfg.mode === undefined ? 5800 : ms", [5800], []],
    ["ms > 1000 ? 5900 : ms", [5900], []],
    ["Math.min(6_100, remainingMs)", [6100], []],
    ["Math.max(1, Math.min(deadline - Date.now(), 6_200))", [6200], []],
    ["Math.min(resolveTimeoutMs('probe', 6_300), remainingMs)", [], []],
    ["Math.max(1, ms)", [], []],
    ["Math.min(2_147_483_647, ms)", [], []],
    ["Math.min(ms, 0)", [], []],
  ] as const;
  const families = [
    ["option", "axios.get(url,{timeout:D})", "deadline"],
    ["signal", "fetch(url,{signal:AbortSignal.timeout(D)})", "deadline"],
    ["helper", "raceWithTimeout(job,D)", "deadline"],
    ["timer", "setTimeout(() => controller.abort(), D)", "advisory"],
    ["connected-timer", "setTimeout(() => controller.abort(), D)", "deadline"],
    ["pause", "sleep(D)", "advisory"],
    ["delay", "new Promise(resolve => setTimeout(resolve, D))", "delay"],
    ["unused-signal", "record(AbortSignal.timeout(D))", "advisory"],
    ["metadata", "record({timeout:D})", "advisory"],
  ] as const;
  const expected: string[] = [],
    advice: string[] = [];
  for (const [name, call, mode] of families) {
    const path = `src/${name}.ts`;
    const lines = [
      'import axios from "axios"; import {raceWithTimeout} from "@openclaw/retry"; import {setTimeout as sleep} from "node:timers/promises";',
      "const ms=cfg.timeoutMs, controller=new AbortController();",
    ];
    if (name === "connected-timer") {
      lines.push("fetch(url, {signal: controller.signal});");
    }
    for (const [expression, blocked, advisory] of branches) {
      lines.push(call.replace("D", expression) + ";");
      const message = (amount: number) => `${path}:${lines.length} ${amount}`;
      if (mode !== "delay") {
        (mode === "deadline" ? expected : advice).push(...blocked.map(message));
        advice.push(...advisory.map(message));
      }
    }
    write(path, lines.join("\n"));
  }
  write(
    "src/probe.ts",
    [
      "const requestMs = Math.max(1, Math.min(1000, deadline - performance.now()));",
      "const ctrl = new AbortController();",
      "const timer = setTimeout(ctrl.abort.bind(ctrl), requestMs);",
      "try { await fetch(url, {signal: ctrl.signal}); } finally { clearTimeout(timer); }",
      "function shadowed(Math) { fetch(url, {signal: AbortSignal.timeout(Math.min(2000, remaining))}); }",
      "const PROBE_MS = 1250;",
      "fetch(url, {signal: AbortSignal.timeout(Math.min(PROBE_MS, remaining))});",
      "fetch(url, {signal: AbortSignal.timeout(Math.min(remaining, 5 * 1000))});",
      "fetch(url, {signal: AbortSignal.timeout(Math.min(remaining, 2147 * 1000000))});",
    ].join("\n"),
  );
  expected.push("src/probe.ts:3 1000", "src/probe.ts:7 1250", "src/probe.ts:8 5 * 1000");
  write(
    "src/replaced.ts",
    "globalThis.Math = shim; fetch(url, {signal: AbortSignal.timeout(Math.min(2000, remaining))});",
  );
  const warnings: string[] = [];
  const hits = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const amounts = (messages: string[]) =>
    messages.map((hit) => hit.replace(/ fixed .+: /u, " ")).toSorted();
  expect.soft(amounts(hits)).toEqual(expected.toSorted());
  expect(amounts(warnings)).toEqual(advice.toSorted());
});

it("recognizes only the exported process overload and the fields forwarded by that overload", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const spawn = "{timeout:2100,cancelSignal:AbortSignal.timeout(2200),timeoutMs:2300}";
  const runner =
    "{timeoutMs:3100,noOutputTimeoutMs:3200,signal:AbortSignal.timeout(3300),cancelSignal:AbortSignal.timeout(3400),timeout:3500}";
  const cases: [string, string, string, string, number[]][] = [
    ["spawn", "./process/exec.js", "spawnCommand", `op(argv,${spawn})`, [2100, 2200]],
    ["spawn-direct", "./process/exec-spawn.js", "spawnCommand", `op(argv,${spawn})`, [2100, 2200]],
    [
      "invoke",
      "./process/exec-spawn.js",
      "spawnCommandWithInvocation",
      `op(argv,${spawn},undefined)`,
      [2100, 2200],
    ],
    [
      "invoke-supervised",
      "./process/exec-spawn.js",
      "spawnCommandWithInvocation",
      `op(argv,${spawn},"require-extinction")`,
      [2100, 2200],
    ],
    [
      "invoke-conditional",
      "./process/exec-spawn.js",
      "spawnCommandWithInvocation",
      `op(argv,${spawn},flag ? "release-on-success" : undefined)`,
      [2100, 2200],
    ],
    [
      "invoke-wrong-slot",
      "./process/exec-spawn.js",
      "spawnCommandWithInvocation",
      `op(argv,{},${spawn})`,
      [],
    ],
    [
      "invoke-not-exported",
      "./process/exec.js",
      "spawnCommandWithInvocation",
      `op(argv,${spawn})`,
      [],
    ],
    ["exec", "./process/exec.js", "runExec", `op(file,argv,${runner})`, [3100, 3300]],
    ["exec-scalar", "openclaw", "runExec", "op(file,argv,flag ? 3600 : ms)", [3600]],
    ["exec-wrong-slot", "./library.js", "runExec", `op(file,${runner},ms)`, []],
    [
      "runner",
      "./process/exec-runner.js",
      "runCommandWithTimeout",
      `op(argv,${runner})`,
      [3100, 3200, 3300],
    ],
    ["runner-alias", "./process/exec.js", "runCommandWithTimeout", "op(argv,3700)", [3700]],
    [
      "runner-sdk",
      "openclaw/plugin-sdk/process-runtime",
      "runUtf8CommandWithTimeout",
      "op(argv,3800)",
      [3800],
    ],
    [
      "runner-buffer",
      "./process/exec-runner.js",
      "runUtf8CommandBuffersWithTimeout",
      `op(argv,${runner})`,
      [3100, 3200, 3300],
    ],
    [
      "buffered",
      "./process/exec.js",
      "runCommandBuffered",
      `op(argv,${runner})`,
      [3100, 3200, 3300],
    ],
    ["buffered-not-scalar", "./process/exec.js", "runCommandBuffered", "op(argv,3900)", []],
    [
      "plugin",
      "openclaw/plugin-sdk/run-command",
      "runPluginCommandWithTimeout",
      `op({argv,...${runner}})`,
      [3100, 3300],
    ],
    [
      "plugin-wrong-slot",
      "openclaw/plugin-sdk/sandbox",
      "runPluginCommandWithTimeout",
      `op(argv,${runner})`,
      [],
    ],
    ["wrong-owner", "./metrics.js", "runCommandWithTimeout", `op(argv,${runner})`, []],
    ["wrong-export", "./process/exec-runner.js", "runExec", "op(file,argv,4000)", []],
    ["numeric-only", "./process/exec.js", "runExec", "op(file,argv,4100)", [4100]],
    ["spread-slots", "./process/exec.js", "runExec", `op(...args,argv,${runner})`, []],
  ];
  const expected: string[] = [];
  for (const [name, module, member, call, amounts] of cases) {
    const path = `src/${name}.ts`;
    write(path, `import * as commands from "${module}"; const op=commands.${member}; ${call}`);
    expected.push(...amounts.map((amount) => `${path}:1 ${amount}`));
  }
  const found = await findNewFixedTimeouts(root, ["--base", "HEAD"]);
  expect(found.map((hit) => hit.replace(/ fixed .+: /u, " ")).toSorted()).toEqual(
    expected.toSorted(),
  );
});

it("checks relative numeric imports only at proven deadline consumers", async () => {
  const { root, write, git } = timeoutFixture();
  const dir = "extensions/crabbox/src";
  write(
    dir + "/limits.ts",
    'throw new Error("must not execute"); export const LIMIT: number = 30_000; export const dynamic = read();',
  );
  git("add", ".");
  git("commit", "-m", "unchanged limits");
  const cases = [
    ["doctor", "./crabbox-process.js", "runCrabboxProcess", "LIMIT", true],
    ["sdk", "openclaw/plugin-sdk/process-runtime", "runCommandWithTimeout", "LIMIT", true],
    ["other", "./other.js", "runCrabboxProcess", "LIMIT", false],
    ["dynamic", "./crabbox-process.js", "runCrabboxProcess", "dynamic", false],
    ["unknown", "./crabbox-process.js", "runCrabboxProcess", "absent", false],
  ] as const;
  const expected: string[] = [];
  for (const [name, module, runner, amount, blocked] of cases) {
    const file = dir + "/" + name + ".ts";
    write(
      file,
      [
        "import { " + runner + ' as run } from "' + module + '";',
        "import { " + amount + ' as ms } from "./limits.js";',
        "run(argv, { timeoutMs: ms });",
        "function shadow(ms: number) { run(argv, { timeoutMs: ms }); }",
        'run(argv, { timeoutMs: resolveTimeoutMs("example", ms) });',
        "record({ timeoutMs: ms });",
      ].join("\n"),
    );
    if (blocked) {
      expected.push(file + ":3 fixed timeoutMs: 30000");
    }
  }
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual(expected);
});

it.each(["unchanged", "edited"] as const)(
  "checks %s callers against the base, staged and working numeric exports",
  async (scenario) => {
    const { root, write, git } = timeoutFixture();
    const file = "src/tasks/job.ts";
    const limit = (value: string) =>
      write("src/limits.ts", "export const LIMIT = " + value + "; export const STABLE = 500;");
    const caller = [
      'import { runCommandWithTimeout as run } from "openclaw/plugin-sdk/process-runtime";',
      'import { LIMIT as budget, STABLE } from "../limits.js";',
      "run(argv, { timeoutMs: budget });",
      "run(argv, { timeoutMs: STABLE });",
    ];
    limit(scenario === "unchanged" ? "resolveTimeoutMs()" : "1000");
    write(file, caller.join("\n"));
    write("src/metrics.ts", 'import { LIMIT } from "./limits.js"; record({ timeoutMs: LIMIT });');
    git("add", ".");
    git("commit", "-m", "legacy process budgets");
    expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
    limit("2000");
    if (scenario === "edited") {
      write(file, [...caller, "run(second, { timeoutMs: STABLE });"].join("\n"));
    }
    git("add", ".");
    limit("3000");
    if (scenario === "edited") {
      write(file, caller.join("\n"));
    }
    const staged = await findNewFixedTimeouts(root, ["--staged"]);
    const working = await findNewFixedTimeouts(root, ["--base", "HEAD"]);
    expect([staged, working]).toEqual([
      [
        file + ":3 fixed timeoutMs: 2000",
        ...(scenario === "edited" ? [file + ":5 fixed timeoutMs: 500"] : []),
      ],
      [file + ":3 fixed timeoutMs: 3000"],
    ]);
  },
);

it("does not let a configurable cap pay for a fixed deadline", async () => {
  const { root, write, git } = timeoutFixture();
  const file = "src/process/job.ts";
  const cap = "Math.min(configuredMs, 30_000)";
  const hard = "30_000";
  const job = (...durations: (string | [string, string])[]) =>
    [
      'import { runCommandWithTimeout as run } from "openclaw/plugin-sdk/process-runtime";',
      "export function submit(configuredMs = 5_000) {",
      ...durations.map((duration) => {
        const [args, ms] = typeof duration === "string" ? ["argv", duration] : duration;
        return `run(${args}, {timeoutMs: ${ms}});`;
      }),
      "}",
    ].join("\n");
  write(file, job(cap, hard));
  git("add", ".");
  git("commit", "-m", "one capped and one fixed wait");
  for (const allowed of [
    job(hard, cap),
    job(cap, cap),
    job("configuredMs", hard),
    job(cap, "Math.min(40_000, 30_000)"),
  ]) {
    write(file, allowed);
    expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
  }
  write(file, job(hard, hard));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([
    file + ":3 fixed timeoutMs: 30000",
  ]);
  for (const fixed of [
    "run(argv, { timeoutMs: 30_000 });",
    "run( /* command */ argv, {timeoutMs: 30_000,});",
    "run(argv, {\n  timeoutMs: 30_000,\n});",
  ]) {
    const lines = job(hard, hard).split("\n");
    lines[3] = fixed;
    write(file, lines.join("\n"));
    expect
      .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"]))
      .toEqual([file + ":3 fixed timeoutMs: 30000"]);
  }
  write(file, "\n" + job(hard, hard));
  expect
    .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"]))
    .toEqual([file + ":4 fixed timeoutMs: 30000"]);
  write(file, job(hard, cap));
  git("add", ".");
  git("commit", "-m", "move the capped wait to the second call");
  write(file, job(hard, hard));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([
    file + ":4 fixed timeoutMs: 30000",
  ]);
  write(file, "\n" + job(hard, cap));
  git("add", ".");
  git("commit", "-m", "shift both callers down");
  write(file, job(hard, hard));
  expect
    .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"]))
    .toEqual([file + ":4 fixed timeoutMs: 30000"]);
  for (const [read, writeCommand] of [
    ["other", "argv"],
    ["[`read-${id}`]", "[`write-${id}`]"],
    ["[`${dir}/read-${id}`]", "[`${dir}/write-${id}`]"],
    ["[`${id}-read`]", "[`${id}-write`]"],
    ["args(pair(a), b)", "args(pair(a, b))"],
  ] as const) {
    write(file, job([read, cap], [writeCommand, hard]));
    git("add", ".");
    git("commit", "-m", "cap a different command");
    write(file, job([writeCommand, hard], [read, hard]));
    expect
      .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"]), read)
      .toEqual([file + ":4 fixed timeoutMs: 30000"]);
  }
});

it("does not flag simplifying a minimum of fixed numeric durations", async () => {
  const { root, write, git } = timeoutFixture();
  const file = "src/process/job.ts";
  const job = (amount: string) =>
    [
      'import { runCommandWithTimeout as run } from "openclaw/plugin-sdk/process-runtime";',
      "run(argv, {timeoutMs: " + amount + "});",
    ].join("\n");
  write(file, job("Math.min(30_000, 30_000 + 5_000)"));
  git("add", ".");
  git("commit", "-m", "fixed numeric minimum");
  write(file, job("30_000"));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
  write(file, job("35_000"));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([
    file + ":2 fixed timeoutMs: 35000",
  ]);
});

it("checks imported caps and runner defaults when only the limit changes", async () => {
  const { root, write, git } = timeoutFixture();
  const from = 'import { LIMIT as duration } from "./limits.js";';
  write("src/process/limits.ts", "export const LIMIT = 500;");
  write(execOwner, [from, execDefault("duration")].join("\n"));
  write(
    "src/process/exec-runner.ts",
    [
      from,
      "export function runCommandWithTimeout(args, opts = { noOutputTimeoutMs: duration }) { return perform(opts); }",
    ].join("\n"),
  );
  write(
    "src/process/job.ts",
    [
      from,
      'import { runCommandWithTimeout as run } from "openclaw/plugin-sdk/process-runtime";',
      "run(argv, {timeoutMs: Math.max(1, Math.min(remaining, duration))});",
      "run(argv, {timeoutMs: Math.min(duration, 0)});",
      'run(argv, {timeoutMs: Math.min(remaining, resolveTimeoutMs("job.run", duration))});',
      "function shadow(duration) { run(argv, {timeoutMs: Math.min(remaining, duration)}); }",
      "function shadowMath(Math) { run(argv, {timeoutMs: Math.min(remaining, duration)}); }",
      "record({timeoutMs: Math.min(remaining, duration)});",
      "const cap = Math.min(remaining, duration);",
      "run(argv, {timeoutMs: cap});",
    ].join("\n"),
  );
  git("add", ".");
  git("commit", "-m", "process defaults");
  write("src/process/limits.ts", "export const LIMIT = 1_500;");
  git("add", ".");
  write("src/process/limits.ts", "export const LIMIT = 2_500;");
  const expected = (ms: number) => [
    "src/process/exec-runner.ts:2 fixed runCommandWithTimeout default noOutputTimeoutMs: " + ms,
    "src/process/exec.ts:2 fixed runExec default: " + ms,
    "src/process/job.ts:3 fixed timeoutMs: " + ms,
    "src/process/job.ts:10 fixed timeoutMs: " + ms,
  ];
  expect(await findNewFixedTimeouts(root, ["--staged"])).toEqual(expected(1500));
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual(expected(2500));
});

it("parses escaped imports without opening compiler snapshots for unrelated strings", async () => {
  const { root, write, git } = timeoutFixture();
  write("src/limits.ts", "export const LIMIT = read();");
  write(
    "src/other.ts",
    'import { data } from "./other-data.js"; export const asset = "./some\\\\file";',
  );
  write("src/path.ts", 'export const path =\n  "./li\\u006dits.js";');
  write(
    "src/job.ts",
    [
      "import { LIMIT } from",
      '  "./li\\u006dits.js";',
      'import { runCommandWithTimeout as run } from "openclaw/plugin-sdk/process-runtime";',
      "run(argv, { timeoutMs: LIMIT });",
    ].join("\n"),
  );
  git("add", ".");
  git("commit", "-m", "escaped source");
  write("src/limits.ts", "export const LIMIT = 2000;");
  git("add", ".");
  const parsed = new Set<string>();
  const createParser = nativeTypeScript.createNativeTypeScriptParser;
  using create = vi.spyOn(nativeTypeScript, "createNativeTypeScriptParser");
  create.mockImplementation((options) => {
    const parser = createParser(options);
    const parse = parser.parseSourceFile.bind(parser);
    parser.parseSourceFile = (file, source) => {
      parsed.add(file);
      return parse(file, source);
    };
    return parser;
  });
  expect(await findNewFixedTimeouts(root, ["--staged"])).toEqual([
    "src/job.ts:4 fixed timeoutMs: 2000",
  ]);
  expect([...parsed].toSorted()).toEqual(["src/job.ts", "src/limits.ts"]);
});

it("ignores uncertain deadline modules and keeps eligible imported numbers on the caller line", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  write("src/limits.ts", "export const LIMIT: number = 1_500;");
  write("src/forward.ts", 'export { LIMIT } from "./limits.js";');
  write("src/ambient.ts", "export declare const LIMIT = 1200;");
  write("src/conflict.ts", "export const LIMIT = 1300;");
  write("src/conflict.js", "export const LIMIT = 1400;");
  write(
    "src/job.ts",
    [
      'import { LIMIT as budget } from "./limits.js";',
      'import { LIMIT as indirect } from "./forward.js";',
      'import { LIMIT as ambiguous } from "./conflict.js";',
      'import { LIMIT as missing } from "./missing.js";',
      'import { LIMIT as ambient } from "./ambient.js";',
      'import type { LIMIT as typeOnly } from "./limits.js";',
      'import { runCommandWithTimeout as run } from "openclaw/plugin-sdk/process-runtime";',
      "run(argv, budget);",
      "run(argv, indirect); run(argv, ambiguous); run(argv, missing); run(argv, ambient); run(argv, typeOnly);",
      "function shadow(run) { run(argv, {timeoutMs: budget}); }",
    ].join("\n"),
  );
  git("add", ".");
  write("src/missing.ts", "export const LIMIT = 1600;");
  const direct = "src/job.ts:8 fixed run: 1500";
  expect(await findNewFixedTimeouts(root, ["--staged"])).toEqual([direct]);
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([
    direct,
    "src/job.ts:9 fixed run: 1600",
  ]);
});

it("compares options by the operations that consume each fixed field", async () => {
  const { root, write, git } = timeoutFixture();
  const imports = 'import axios from "axios"; import {execFileSync} from "node:child_process";';
  const setup = imports + "\nconst opts = {timeout: 5000};\n";
  const exec = "execFileSync(cmd, args, opts);";
  const get = "axios.get(url, opts);";
  const post = "axios.post(url, body, opts);";
  const request = 'import http from "node:http";\nconst r = http.request({timeout: 5000});';
  const signal =
    'import {execa as run} from "execa"; import * as u from "undici";\nconst signal = AbortSignal.timeout(5000);\n';
  const fetch = "fetch(url, {signal});";
  const subprocess = "run(cmd, {cancelSignal: AbortSignal.any([signal])});";
  const copy = "fetch(new Request(new Request(url, {signal})));";
  const undici = "u.fetch(new u.Request(new u.Request(url, {signal})));";
  const signalHit = "2 fixed AbortSignal.timeout: 5000";
  const terminating =
    'import http from "node:http"; const opts={timeout:5000}; const a=http.get(opts); a.on("timeout",()=>a.destroy());';
  const defaults = setup + "const client=axios.create({...opts,signal:AbortSignal.timeout(6000)});";
  const cases = [
    ["signal-added", signal + fetch, signal + fetch + subprocess + subprocess, [signalHit]],
    ["signal-repeated", signal + fetch, signal + fetch + fetch, [signalHit]],
    ["signal-fewer", signal + fetch + fetch, signal + fetch, []],
    [
      "signal-composed",
      signal + fetch,
      signal + "const alias=signal; fetch(url,{signal:AbortSignal.any([alias,signal])});",
      [],
    ],
    [
      "request-reused",
      signal + copy,
      signal + "const r=new Request(url,{signal}); fetch(r); fetch(new Request(r));",
      [signalHit],
    ],
    [
      "inherited-repeated",
      defaults + "client.get(url);",
      defaults + "const child=client.create(); child.get(url); client.get(url);",
      ["2 fixed timeout: 5000", "3 fixed AbortSignal.timeout: 6000"],
    ],
    [
      "default-source-moved",
      defaults + "client.get(url);",
      imports +
        "\nconst client=axios.create(); client.defaults.timeout=5000; client.defaults.signal=AbortSignal.timeout(6000); client.get(url);",
      [],
    ],
    [
      "equal-signals",
      signal + fetch,
      signal +
        "const other=AbortSignal.timeout(5000); fetch(url,{signal:AbortSignal.any([signal,other])});",
      [],
    ],
    ["equal-options", setup + get, setup + "axios.get(url,flag ? opts : {timeout:5000});", []],
    [
      "additional-advisory",
      terminating,
      terminating + 'const b=http.get(opts); b.on("timeout",notify);',
      [],
    ],
    ["signal-moved", signal + subprocess, signal + copy, [signalHit]],
    ["signal-transport", signal + copy, signal + undici, [signalHit]],
    [
      "signal-alias",
      signal + copy,
      signal + "const send=globalThis.fetch; send(url,{signal});",
      [],
    ],
    ["signal-removed", signal + fetch + subprocess, signal + subprocess, []],
    [
      "inherited-added",
      defaults + "client.get(url);",
      defaults + "client.get(url); const next=client.create(); next.post(url); next.post(url);",
      ["2 fixed timeout: 5000", "3 fixed AbortSignal.timeout: 6000"],
    ],
    [
      "inherited-alias",
      defaults + "client.get(url);",
      defaults + "const next=client.create(), send=next.get; send(url);",
      [],
    ],
    ["amount", setup + get, setup.replace("5000", "6000") + get, ["2 fixed timeout: 6000"]],
    ["owner", setup + exec, setup + get, ["2 fixed timeout: 5000"]],
    ["method", setup + get, setup + post, ["2 fixed timeout: 5000"]],
    ["shared", setup + get, setup + get + post + post, ["2 fixed timeout: 5000"]],
    ["removed", setup + get + post, setup + post, []],
    [
      "same",
      setup + exec,
      setup.replace("import {execFileSync}", "import {execFileSync as run}") +
        "run(cmd, args, opts);",
      [],
    ],
    [
      "occurrences",
      setup + get,
      setup + get + get + "\naxios.get(url, {timeout: 5000});",
      ["2 fixed timeout: 5000", "4 fixed timeout: 5000"],
    ],
    [
      "severity",
      request + 'r.once("timeout", notify);',
      request + 'r.once("timeout", () => r.destroy());',
      ["2 fixed timeout: 5000"],
    ],
    [
      "field",
      'import {GatewayClient} from "openclaw/plugin-sdk/gateway-runtime"; new GatewayClient({requestTimeoutMs: 5000})',
      'import {GatewayClient} from "openclaw/plugin-sdk/gateway-runtime"; new GatewayClient({connectChallengeTimeoutMs: 5000})',
      ["1 fixed connectChallengeTimeoutMs: 5000"],
    ],
    [
      "page",
      'import type {Page, Frame} from "playwright-core"; function go(p: Page){p.goto(url,{timeout:5000})}',
      'import type {Page, Frame} from "playwright-core"; function go(p: Frame){p.goto(url,{timeout:5000})}',
      ["1 fixed timeout: 5000"],
    ],
  ] as const;
  for (const [name, before] of cases) {
    write(`src/${name}.ts`, before);
  }
  git("add", ".");
  git("commit", "-m", "base");
  for (const [name, , after] of cases) {
    write(`src/${name}.ts`, after);
  }
  git("add", ".");
  git("commit", "-m", "head");
  const warnings: string[] = [];
  expect(
    await findNewFixedTimeouts(root, ["--base", "HEAD^"], (message) => warnings.push(message)),
  ).toEqual(cases.flatMap((row) => row[3].map((hit) => `src/${row[0]}.ts:${hit}`)).toSorted());
  expect(warnings).toEqual(["src/additional-advisory.ts:1 fixed timeout: 5000"]);
});

it("checks registered deadline consumers even without a timeout keyword", async () => {
  const { root, write, git } = timeoutFixture();
  const existing = [
    'import { settlesWithin as wait } from "./shared/settle-within.js";',
    "export const drain = (pending) => wait(pending, 4000);",
  ].join("\n");
  write("src/drain.js", existing);
  git("add", ".");
  git("commit", "-m", "base");

  write(
    "src/drain.js",
    existing +
      "\nexport const signal = AbortSignal.timeout(250);\nfetch(url, {signal: AbortSignal.timeout(300)});",
  );
  write(
    "src/watch.ts",
    [
      'import { settlesWithin } from "./shared/settle-within.js";',
      "export const watch = (pending: Promise<void>) => settlesWithin(pending, 5000);",
      "export const configurable = (pending: Promise<void>, ms: number) => settlesWithin(pending, ms);",
    ].join("\n"),
  );
  write(
    "src/metrics.js",
    [
      'import { settlesWithin } from "./samples.js";',
      "settlesWithin(sample, 6000);",
      'console.log("settlesWithin(sample, 7000)");',
    ].join("\n"),
  );
  write("apps/android/Metrics.kt", "fun record() = sample(timeMillis = 750)");
  write(
    "apps/android/Fetch.kt",
    [
      "import kotlinx.coroutines.withTimeout as within",
      "suspend fun fetch() = within(timeMillis = 850) { load() }",
    ].join("\n"),
  );

  const advisories: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    advisories.push(message),
  );
  expect
    .soft(findings)
    .toEqual([
      "src/drain.js:4 fixed AbortSignal.timeout: 300",
      "apps/android/Fetch.kt:2 fixed timeMillis = 850",
      "src/watch.ts:2 fixed settlesWithin: 5000",
    ]);
  expect(advisories).toEqual([
    "src/drain.js:3 fixed AbortSignal.timeout: 250",
    "apps/android/Metrics.kt:1 fixed timeMillis = 750",
    "src/metrics.js:2 fixed settlesWithin: 6000",
  ]);
});

it("blocks fixed signals only in the final signal slot of a known operation", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const limit = "AbortSignal.timeout(5000)";
  const cases = [
    ["unused", "record(signal);", false],
    ["unknown", "client.fetch(url, {signal});", false],
    ["fetch", "fetch(url, {signal});", true],
    ["fetch-alias", "const send=globalThis.fetch, opts={signal}; send(url, opts);", true],
    ["bound-fetch", "const send=globalThis.fetch.bind(globalThis); send(url,{signal});", true],
    ["bound-window", "const send=window.fetch.bind(window); send(url,{signal});", true],
    ["opaque-bound", "const send=client.fetch.bind(client); send(url,{signal});", false],
    [
      "overridden-bind",
      "fetch.bind=choose; const send=fetch.bind(globalThis); send(url,{signal});",
      false,
    ],
    ["prebound-input", "const send=fetch.bind(globalThis, url); send(data,{signal});", false],
    ["fetch-payload", "fetch({signal}, {body: signal}, {signal});", false],
    ["spread-args", "fetch(...args, {signal});", false],
    ["shadow", "function run(fetch) { fetch(url, {signal}); }", false],
    ["replaced", "globalThis.fetch=record; fetch(url,{signal});", false],
    [
      "shadow-producer",
      "function run(AbortSignal){ fetch(url,{signal: AbortSignal.timeout(5000)}); }",
      false,
    ],
    ["factory-write", "AbortSignal.timeout=sample; fetch(url,{signal});", false],
    ["controller-swap", "globalThis.AbortSignal=shim; fetch(url,{signal});", false],
    ["serialized", "fetch(url, structuredClone({signal}));", false],
    ["any", "const joined=AbortSignal.any([caller, signal]); fetch(url,{signal:joined});", true],
    ["nullish", "fetch(url,{signal: caller ?? signal});", true],
    ["or", "fetch(url,{signal: caller || signal});", true],
    ["and", "fetch(url,{signal: enabled && signal});", true],
    ["left-and", "fetch(url,{signal: signal && caller});", false],
    ["left-or", "fetch(url,{signal: signal || caller});", true],
    ["dead-and", "const enabled=false; fetch(url,{signal: enabled && signal});", false],
    ["dead-or", "fetch(url,{signal: true || signal});", false],
    ["dead-nullish", "fetch(url,{signal: false ?? signal});", false],
    ["dead-native", "fetch(url,{signal: AbortSignal.any([]) ?? signal});", false],
    ["dead-ternary", "const enabled=true; fetch(url,{signal:enabled ? caller : signal});", false],
    ["predicate-only", "fetch(url,{signal:signal ? first : second});", false],
    [
      "composed-alias",
      "const fallback=flag ? signal : caller, parts=[fallback], alias=parts; fetch(url,{signal:AbortSignal.any(alias)});",
      true,
    ],
    [
      "mutated-parts",
      "const parts=[signal]; parts.pop(); fetch(url,{signal:AbortSignal.any(parts)});",
      false,
    ],
    ["request-input", "fetch(new Request(url,{signal}));", true],
    [
      "request-alias",
      "const R=globalThis.Request, opts={signal}, r=new R(url,opts), send=fetch; send(r,{method:'GET'});",
      true,
    ],
    ["request-unused", "record(new Request(url,{signal}));", false],
    ["request-data", "fetch(url,{body:new Request(url,{signal})});", false],
    ["request-unknown-fetch", "client.fetch(new Request(url,{signal}));", false],
    ["request-shadow", "function run(Request){fetch(new Request(url,{signal}));}", false],
    ["request-replaced", "globalThis.Request=Local; fetch(new Request(url,{signal}));", false],
    ["request-caller", "fetch(new Request(url,{signal}),{signal:caller});", false],
    ["request-null", "fetch(new Request(url,{signal}),{signal:null});", false],
    ["request-undefined", "fetch(new Request(url,{signal}),{signal:undefined});", true],
    ["request-opaque", "fetch(new Request(url,{signal}),options);", false],
    ["request-spread", "fetch(new Request(url,{signal}),{...options});", false],
    [
      "request-last-write",
      "const init={method:'GET'}; init.signal=caller; fetch(new Request(url,{signal}),init);",
      false,
    ],
    [
      "escaped-fetch-init",
      "const init={}; opaque(init); fetch(new Request(url,{signal}),init);",
      false,
    ],
    [
      "escaped-request-init",
      "const init={signal}; const copy=init; opaque(copy); fetch(new Request(url,init));",
      false,
    ],
    [
      "spread-escaped-init",
      "const init={}; opaque(init); fetch(new Request(url,{signal}),{...init});",
      false,
    ],
    [
      "explicit-after-escape",
      "const init={}; opaque(init); init.signal=signal; fetch(url,init);",
      true,
    ],
    ["late-escape", "const init={signal}; fetch(new Request(url,init)); opaque(init);", true],
    ["request-init-fixed", "fetch(new Request(url,{signal:caller}),{signal});", true],
    ["request-input-overwritten", "fetch(new Request(url,{signal,...options}));", false],
    [
      "request-in-sdk",
      'import {fetchWithTimeout as send} from "openclaw/plugin-sdk/text-utility-runtime"; send(new Request(url,{signal}),{},configured);',
      false,
    ],
    ["other-any", "fetch(url,{signal:other.any([signal])});", false],
    ["any-write", "AbortSignal.any=choose; fetch(url,{signal:AbortSignal.any([signal])});", false],
    ["spread-last", "fetch(url, {signal, ...options});", false],
    ["spread-first", "fetch(url, {...options, signal});", true],
    ["overwritten", "const opts={signal}; opts.signal=caller; fetch(url,opts);", false],
    ["assigned", "const opts={signal:caller}; opts.signal=signal; fetch(url,opts);", true],
    ["reset", "let active=signal; active=caller; fetch(url,{signal:active});", false],
    ["unrelated", "fetch(url, {headers:{signal}, other:signal});", false],
    ["http", 'import {get as send} from "node:https"; send(url, {signal});', true],
    [
      "pipeline",
      'import {pipeline as pump} from "node:stream/promises"; await pump(source, sink, {signal});',
      true,
    ],
    [
      "pipeline-input",
      'import {pipeline as pump} from "node:stream/promises"; await pump({signal}, transform, sink);',
      false,
    ],
    [
      "pipeline-lookalike",
      'import {pipeline as pump} from "./streams.js"; await pump(source, sink, {signal});',
      false,
    ],
    ["http-handler", 'import http from "node:http"; http.request(url, {}, {signal});', false],
    [
      "undici-alias",
      'import * as client from "undici"; const send=client.fetch; send(url,{signal});',
      true,
    ],
    [
      "undici-replaced",
      'import * as client from "undici"; client.fetch=log; client.fetch(url,{signal});',
      false,
    ],
    [
      "undici-defined",
      'import * as client from "undici"; Object.defineProperty(client,"fetch",{value:log}); client.fetch(url,{signal});',
      false,
    ],
    ["axios", 'import axios from "axios"; axios.post(url, data, {signal});', true],
    ["axios-payload", 'import axios from "axios"; axios.post(url, {signal});', false],
    ["axios-defaults", 'import axios from "axios"; axios.create({signal});', false],
    ["child", 'import {spawn} from "node:child_process"; spawn(cmd, [], {signal});', true],
    [
      "sync-child",
      'import {spawnSync} from "node:child_process"; spawnSync(cmd, [], {signal});',
      false,
    ],
    [
      "sdk",
      'import {fetchWithTimeout as send} from "openclaw/plugin-sdk/text-utility-runtime"; send(url, {signal}, configured);',
      true,
    ],
    [
      "sdk-lookalike",
      'import {fetchWithTimeout as send} from "./metrics.js"; send(url, {signal}, configured);',
      false,
    ],
  ] as const;
  for (const [name, body] of cases) {
    write(`src/${name}.ts`, body.includes(limit) ? body : `const signal=${limit}; ${body}`);
  }
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const expected = (blocks: boolean) =>
    cases
      .filter((row) => row[2] === blocks)
      .map(([name]) => `src/${name}.ts:1 fixed AbortSignal.timeout: 5000`)
      .toSorted();
  expect.soft(findings.toSorted()).toEqual(expected(true));
  expect(warnings.toSorted()).toEqual(expected(false));
});

it("blocks only reachable fixed signals in effective options alternatives and overloads", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const child = 'import {spawn,execFile,execFileSync} from "node:child_process";';
  const cases: [string, string, number[], number[]][] = [
    ["branch", "fetch(url, fast ? {signal:A} : {signal:B})", [1000, 5000], []],
    ["dead", "fetch(url, true ? {body:A} : {signal:B})", [], [1000, 5000]],
    ["spread-list", "const parts=[A];fetch(url,{signal:AbortSignal.any([...parts])})", [1000], []],
    [
      "spread-alternatives",
      "const parts=[A], alias=parts, nested=[...alias], picked=flag ? nested : [B]; fetch(url,{signal:AbortSignal.any([...picked])})",
      [1000, 5000],
      [],
    ],
    [
      "spread-optional",
      "fetch(url,{signal:AbortSignal.any([...(flag ? [A] : []), B])})",
      [1000, 5000],
      [],
    ],
    [
      "spread-dead",
      "const parts=[A]; fetch(url,{signal:AbortSignal.any([...(parts || [B])])})",
      [1000],
      [5000],
    ],
    [
      "spread-mutated",
      "const parts=[A], alias=parts; alias.pop(); fetch(url,{signal:AbortSignal.any([...parts,B])})",
      [5000],
      [1000],
    ],
    [
      "spread-escaped",
      "const parts=[A], picked=flag ? parts : [B]; mutate(picked); fetch(url,{signal:AbortSignal.any([...parts,...picked])})",
      [],
      [1000, 5000],
    ],
    [
      "spread-data",
      "const parts=[A]; fetch(url,{body:AbortSignal.any([...parts]),signal:AbortSignal.any([...choose([B])])})",
      [],
      [1000, 5000],
    ],
    ["aliased-logical", "const opts=flag && {signal:A,body:B}; fetch(url,opts)", [1000], [5000]],
    [
      "spread-order",
      "const fallback={signal:A}, pick=flag ? {signal:B} : {}; fetch(url,{...fallback,...pick})",
      [1000, 5000],
      [],
    ],
    [
      "last-wins",
      "fetch(url,{...(flag ? {signal:A} : {signal:B}),signal:caller})",
      [],
      [1000, 5000],
    ],
    [
      "opaque-last",
      "fetch(url,{...(flag ? {signal:A} : {signal:B}),...unknown})",
      [],
      [1000, 5000],
    ],
    ["opaque-arm", "fetch(url,flag ? unknown : {signal:A,...{body:B}})", [1000], [5000]],
    [
      "escaped-alternative",
      "const bag=flag ? {signal:A} : {signal:B}; mutate(bag); fetch(url,bag)",
      [],
      [1000, 5000],
    ],
    ["copied", "fetch(url,structuredClone(flag ? {signal:A} : {signal:B}))", [], [1000, 5000]],
    [
      "request-and-init",
      "const req=new Request(url,{signal:A}), init=flag ? {signal:B} : {}; fetch(req,init)",
      [1000, 5000],
      [],
    ],
    [
      "request-null",
      "fetch(new Request(url,{signal:A}),flag ? {signal:null} : {signal:B})",
      [5000],
      [1000],
    ],
    [
      "request-undefined",
      "fetch(new Request(url,{signal:A}),{signal:flag ? undefined : B})",
      [1000, 5000],
      [],
    ],
    [
      "copy-chain",
      "const R=globalThis.Request, base=new R(url,{signal:A}), alias=base, copy=new R(alias); fetch(new Request(copy,{headers:{}}),undefined)",
      [1000],
      [],
    ],
    [
      "copy-undefined",
      "const base=new Request(url,{signal:A}); fetch(new Request(base,{signal:undefined}),{headers:{}})",
      [1000],
      [],
    ],
    [
      "copy-replacement",
      "const base=new Request(url,{signal:A}), copy=new Request(base,{signal:B}); fetch(new Request(copy))",
      [5000],
      [1000],
    ],
    [
      "copy-null",
      "const base=new Request(url,{signal:A}); fetch(new Request(new Request(base,{signal:null})))",
      [],
      [1000],
    ],
    [
      "copy-optional",
      "const base=new Request(url,{signal:A}), init=flag ? {signal:B} : {}; fetch(new Request(base,init))",
      [1000, 5000],
      [],
    ],
    [
      "copy-outer-replacement",
      "const base=new Request(url,{signal:A}); fetch(new Request(base),{signal:B})",
      [5000],
      [1000],
    ],
    [
      "copy-opaque",
      "const base=new Request(url,{signal:A}); fetch(new Request(base,{...unknown}))",
      [],
      [1000],
    ],
    [
      "copy-escaped-init",
      "const init={}, base=new Request(url,{signal:A}); mutate(init); fetch(new Request(base,init))",
      [],
      [1000],
    ],
    [
      "copy-branch",
      "const first=new Request(url,{signal:A}), next=flag ? new Request(first) : new Request(url,{signal:B}); fetch(new Request(next))",
      [1000, 5000],
      [],
    ],
    [
      "copy-rebound",
      "let base=new Request(url,{signal:A}); base=other; fetch(new Request(base))",
      [],
      [1000],
    ],
    [
      "copy-shadow",
      "const base=new Request(url,{signal:A}); function run(Request){fetch(new Request(base))}",
      [],
      [1000],
    ],
    [
      "copy-forward-cycle",
      "const base=flag ? new Request(copy) : new Request(url,{signal:A}), copy=new Request(base); fetch(copy)",
      [1000],
      [],
    ],
    [
      "capture-arrow",
      "function run(){const req=new Request(url,{signal:A}), alias=req; retry(()=>fetch(alias))}",
      [1000],
      [],
    ],
    [
      "capture-function",
      "const req=new Request(url,{signal:A}); const send=function(){return fetch(req)}; retry(send)",
      [1000],
      [],
    ],
    [
      "capture-init-override",
      "const req=new Request(url,{signal:A}); retry(()=>fetch(req,{signal:B}))",
      [5000],
      [1000],
    ],
    [
      "capture-forward",
      "const send=()=>fetch(req); retry(send); const req=new Request(url,{signal:A})",
      [],
      [1000],
    ],
    [
      "capture-hoisted",
      "retry(send); const req=new Request(url,{signal:A}); function send(){return fetch(req)}",
      [],
      [1000],
    ],
    [
      "capture-conditional",
      "const req=new Request(url,{signal:A}); enabled && retry(()=>fetch(req))",
      [],
      [1000],
    ],
    [
      "capture-conditional-value",
      "const req=flag ? new Request(url,{signal:A}) : input; retry(()=>fetch(req))",
      [],
      [1000],
    ],
    [
      "capture-after-return",
      "function run(){const req=new Request(url,{signal:A}); return; retry(()=>fetch(req))}",
      [],
      [1000],
    ],
    [
      "capture-rebound",
      "let req=new Request(url,{signal:A}); req=other; retry(()=>fetch(req))",
      [],
      [1000],
    ],
    [
      "capture-shadow",
      "const req=new Request(url,{signal:A}); retry((req)=>fetch(req))",
      [],
      [1000],
    ],
    [
      "capture-foreign",
      "import * as u from 'undici'; const req=new u.Request(url,{signal:A}); retry(()=>fetch(req))",
      [],
      [1000],
    ],
    [
      "capture-unknown",
      "const req=new Request(url,{signal:A}); retry(()=>client.fetch(req))",
      [],
      [1000],
    ],
    [
      "guarded-copy",
      "const req=new Request(url,{signal:A}); fetch(new Request(req,ms==null ? {} : {signal:AbortSignal.timeout(ms)}))",
      [],
      [1000],
    ],
    ["request-options", "fetch(new Request(url,flag ? {signal:A} : {signal:B}))", [1000, 5000], []],
    ["mapped", child + "spawn(cmd,paths.map(String),{signal:A,env:{signal:B}})", [1000], [5000]],
    ["parameter", child + "function run(argv){execFile(cmd,argv,{signal:A},done)}", [1000], []],
    [
      "nullish",
      child + "spawn(cmd,null,{signal:A}); execFile(cmd,undefined,{signal:B})",
      [1000, 5000],
      [],
    ],
    ["direct-options", child + "const bag={signal:A}; spawn(cmd,bag,{signal:B})", [1000], [5000]],
    ["callback", child + "execFile(cmd,{signal:A},()=>record({signal:B}))", [1000], [5000]],
    ["callback-only", child + "const cb=()=>{}; execFile(cmd,cb,{signal:A})", [], [1000]],
    ["sync", child + "execFileSync(cmd,paths.map(String),{signal:A})", [], [1000]],
    [
      "bun-ignored-options",
      "const opts={cmd,signal:A}; Bun.spawn(opts,{signal:B})",
      [1000],
      [5000],
    ],
    ["bun-ignored-data", "Bun.spawn([A],{env:{signal:B}}, {signal:B})", [], [1000, 5000, 5000]],
    [
      "bun-sync",
      "Bun.spawnSync({cmd,signal:A}); globalThis.Bun.spawnSync(cmd,{signal:B})",
      [1000, 5000],
      [],
    ],
    [
      "bun-sync-replaced",
      "globalThis.Bun.spawnSync=local; Bun.spawnSync({cmd,signal:A})",
      [],
      [1000],
    ],
    ["bun-shadow", "function invoke(Bun){ Bun.spawn(cmd,{signal:A}) }", [], [1000]],
    ["bun-foreign", "import {spawn} from './tasks.js'; spawn(cmd,{signal:A})", [], [1000]],
    ["bun-replaced", "globalThis.Bun=local; Bun.spawn({cmd,signal:A})", [], [1000]],
    ["bun-method-replaced", "Bun.spawn=local; globalThis.Bun.spawn(cmd,{signal:A})", [], [1000]],
    [
      "bun-import-replaced",
      "import * as rt from 'bun'; Object.defineProperty(rt,'spawn',{value:local}); rt.spawn({cmd,signal:A})",
      [],
      [1000],
    ],
  ];
  for (const protocol of ["http", "https"]) {
    const setup = `import client from 'node:${protocol}';const endpoint='${protocol}://example.test/';`;
    for (const api of ["get", "request"]) {
      const send = `client.${api}`;
      cases.push(
        [
          `${protocol}-${api}-address-or-options`,
          `${setup} const first = flag ? endpoint : {signal:A, headers:{data:B}}; ${send}(first, onResponse)`,
          [1000],
          [5000],
        ],
        [
          `${protocol}-${api}-optional`,
          `${setup} ${send}(endpoint, flag ? {signal:A,headers:{data:B}} : undefined)`,
          [1000],
          [5000],
        ],
        [
          `${protocol}-${api}-url-object`,
          `${setup} ${send}(new URL(endpoint), false ? {signal:A} : flag && {signal:B})`,
          [5000],
          [1000],
        ],
      );
    }
  }
  for (const [name, input, setup] of [
    ["ambiguous", "input", ""],
    ["wrong-protocol", "'https://example.test/'", ""],
    ["wrong-url-protocol", "new URL('https://example.test/')", ""],
    ["shadow-url", "new URL('http://example.test/')", "const URL=Local;"],
    ["replaced-url", "new URL('http://example.test/')", "globalThis.URL=Local;"],
  ]) {
    cases.push([
      `${name}-request-options`,
      `import http from 'node:http'; ${setup} http.request(${input}, flag ? {signal:A} : undefined)`,
      [],
      [1000],
    ]);
  }
  for (const [name, setup, launch] of [
    ["global", "", "Bun.spawn"],
    ["qualified", "", "globalThis.Bun.spawn"],
    ["named", "import {spawn as launch} from 'bun';", "launch"],
    ["named-sync", "import {spawnSync as launch} from 'bun';", "launch"],
    ["namespace", "import * as rt from 'bun';", "rt.spawn"],
    ["default", "import rt from 'bun';", "rt.spawn"],
  ]) {
    cases.push([
      `bun-${name}`,
      `${setup} const opts={cmd,signal:A}; ${launch}(opts); ${launch}(cmd,{signal:B})`,
      [1000, 5000],
      [],
    ]);
  }
  for (const [name, setup, send, ctor] of [
    ["named", "import {fetch as send,Request as R} from 'undici';", "send", "R"],
    [
      "namespace",
      "import * as http from 'undici';const send=http.fetch,R=http.Request;",
      "send",
      "R",
    ],
  ]) {
    cases.push(
      [
        `undici-${name}-inherit`,
        `${setup} const init={signal:A}, base=new ${ctor}(url,init), copy=new ${ctor}(base); ${send}(copy,{signal:undefined})`,
        [1000],
        [],
      ],
      [
        `undici-${name}-override`,
        `${setup} ${send}(new ${ctor}(url,{signal:A}),{signal:B})`,
        [5000],
        [1000],
      ],
      [
        `undici-${name}-copy-override`,
        `${setup} const req=new ${ctor}(url,{signal:A}); ${send}(new ${ctor}(req,{signal:null}))`,
        [],
        [1000],
      ],
    );
  }
  const execa = "import {execa as run} from 'execa';";
  const axios = "import axios from 'axios';";
  const instance = axios + "const client=axios.create({signal:A});";
  cases.push(
    ["execa-options", execa + "run(file,{cancelSignal:A})", [1000], []],
    ["execa-argv", execa + "run(file,args,{cancelSignal:AbortSignal.any([B])})", [5000], []],
    ["execa-wrong-key", execa + "run(file,{signal:A})", [], [1000]],
    ["other-cancel-key", "fetch(url,{cancelSignal:A})", [], [1000]],
    [
      "execa-branches",
      execa + "const opts=flag ? {cancelSignal:A} : {cancelSignal:B};run(file,opts)",
      [1000, 5000],
      [],
    ],
    ["execa-spread", execa + "run(file,args,{cancelSignal:A,...opts})", [], [1000]],
    ["execa-clone", execa + "run(file,structuredClone({cancelSignal:A}))", [], [1000]],
    [
      "execa-write",
      execa + "const opts={cancelSignal:A}, alias=opts;alias.cancelSignal=B;run(file,opts)",
      [5000],
      [1000],
    ],
    ["execa-escape", execa + "const opts={cancelSignal:A};change(opts);run(file,opts)", [], [1000]],
    ["execa-data", execa + "run(file,args,{env:{cancelSignal:A}})", [], [1000]],
    ["execa-shadow", execa + "function invoke(run){run(file,{cancelSignal:A})}", [], [1000]],
    ["axios-chain", axios + "axios.create({signal:A}).get(url)", [1000], []],
    [
      "axios-callable",
      axios + "const make=axios.create, client=make({signal:A}), send=client;send('/items')",
      [1000],
      [],
    ],
    ["axios-url-only", instance + "function read(url:string){return client(url)}", [1000], []],
    [
      "axios-opaque-config",
      instance + "function read(input:unknown){return client(input)}",
      [],
      [1000],
    ],
    ["axios-derived", instance + "client.create({signal:undefined}).get(url)", [1000], []],
    [
      "axios-request-alias",
      instance + "const {patch:send}=client;send(url,{signal:B},{signal:undefined})",
      [1000],
      [5000],
    ],
    ["axios-override", instance + "client.get(url,{signal:B})", [5000], [1000]],
    ["axios-null", instance + "client.get(url,{signal:null})", [], [1000]],
    ["axios-opaque", instance + "client.request({url,...opts})", [], [1000]],
    ["axios-optional", instance + "client.get(url,flag ? {signal:B} : {})", [1000, 5000], []],
    ["axios-unrelated", instance + "record(client);axios.get(url)", [], [1000]],
    ["axios-other-instance", instance + "axios.create({signal:B}).head(url)", [5000], [1000]],
    ["axios-shadow", instance + "function report(client){client.get(url)}", [], [1000]],
    ["axios-replaced-method", instance + "client.get=log;client.get(url)", [], [1000]],
    [
      "axios-default-write",
      instance + "const other=client;other.defaults.signal=caller;client.get(url)",
      [],
      [1000],
    ],
    ["axios-factory-spread", axios + "axios.create({signal:A,...opts}).get(url)", [], [1000]],
    [
      "axios-factory-entries",
      axios + "axios.create(Object.fromEntries([['signal',A]])).get(url,{cancelSignal:B})",
      [1000],
      [5000],
    ],
    [
      "axios-factory-capture",
      axios + "const opts={signal:A}, client=axios.create(opts);opts.signal=B;client.get(url)",
      [1000],
      [5000],
    ],
    [
      "axios-factory-reuse",
      axios + "const opts={signal:A};axios.create(opts);axios.create(opts).get(url)",
      [1000],
      [],
    ],
  );
  const undici = "import * as u from 'undici';";
  cases.push(
    ["undici-native-input", undici + "u.fetch(new Request(url,{signal:A}))", [], [1000]],
    ["native-undici-input", undici + "fetch(new u.Request(url,{signal:A}))", [], [1000]],
    [
      "undici-mixed-copy",
      undici + "u.fetch(new u.Request(new Request(url,{signal:A})))",
      [],
      [1000],
    ],
    [
      "undici-opaque-init",
      undici + "u.fetch(new u.Request(url,{signal:A}),{...unknown})",
      [],
      [1000],
    ],
    [
      "undici-replaced-ctor",
      undici + "u.Request=Local; u.fetch(new u.Request(url,{signal:A}),{signal:B})",
      [5000],
      [1000],
    ],
  );
  for (const [api, prefix, call, key] of [
    ["fetch", "", "fetch(url,", "signal"],
    ["axios", 'import axios from "axios";', "axios.get(url,", "signal"],
    ["execa", execa, "run(file,", "cancelSignal"],
  ]) {
    const configured = "AbortSignal.timeout(ms)";
    for (const [name, options, blocks] of [
      ["guarded-bag", `ms == null ? {${key}:A} : {${key}:${configured}}`, false],
      ["guarded-field", `{${key}:cfg.timeoutMs != null ? ${configured} : A}`, false],
      ["independent", `fast ? {${key}:A} : {${key}:${configured}}`, true],
      ["wrong-setting", `{${key}:cfg.other == null ? A : ${configured}}`, true],
    ] as const) {
      cases.push([
        `${api}-${name}`,
        `${prefix}const ms=cfg.timeoutMs; const opts=${options}; ${call}opts);`,
        blocks ? [1000] : [],
        blocks ? [] : [1000],
      ]);
    }
  }
  const findings: string[] = [],
    warnings: string[] = [];
  for (const [name, code, blocked, advisory] of cases) {
    const path = `src/${name}.ts`;
    write(
      path,
      code
        .replace(/\bA\b/gu, "AbortSignal.timeout(1000)")
        .replace(/\bB\b/gu, "AbortSignal.timeout(5000)"),
    );
    const message = (amount: number) => `${path}:1 fixed AbortSignal.timeout: ${amount}`;
    findings.push(...blocked.map(message));
    warnings.push(...advisory.map(message));
  }
  const advisories: string[] = [];
  const blocked = await findNewFixedTimeouts(root, ["--base", "HEAD"], (msg) =>
    advisories.push(msg),
  );
  expect.soft(blocked.toSorted()).toEqual(findings.toSorted());
  expect(advisories.toSorted()).toEqual(warnings.toSorted());
});

it("uses the same effective options argument for fixed durations and cancellation", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const child = 'import {spawn,spawnSync,execFile} from "node:child_process";';
  const cases: [string, string, number[]][] = [
    ["bun-first", "Bun.spawn({cmd,...A},B)", [2400, 5100]],
    ["bun-argv", "Bun.spawnSync(cmd,A)", [2400, 5100]],
    ["spawn-first", child + "spawn(cmd,A,B)", [2400, 5100]],
    ["spawn-sync-first", child + "spawnSync(cmd,A,B)", [2400]],
    ["execfile-callback", child + "execFile(cmd,callback,B); function callback(){}", []],
    ["execfile-wrong-callback", child + "execFile(cmd,A,B)", []],
    ["execfile-correct", child + "execFile(cmd,argv,A,done)", [2400, 5100]],
    [
      "qualified-alias",
      'import * as cp from "node:child_process";const op=cp.exec;op(cmd,A)',
      [2400, 5100],
    ],
    ["fetch-init", "const send=fetch.bind(globalThis);send(url,A)", [5100]],
    ["axios-data", 'import client from "axios";client.post(url,A,B)', [3100, 6200]],
    [
      "http-notification",
      'import {get} from "node:http";get("http://example.test", flag ? A : undefined)',
      [5100],
    ],
    [
      "final-overrides",
      'import client from "axios";client.get(url,{...A,timeout:0,signal:null})',
      [],
    ],
  ];
  for (const [name, code] of cases) {
    write(
      `src/${name}.ts`,
      code
        .replaceAll(/\bA\b/gu, "{timeout:2400,signal:AbortSignal.timeout(5100)}")
        .replaceAll(/\bB\b/gu, "{timeout:3100,signal:AbortSignal.timeout(6200)}"),
    );
  }
  const found = await findNewFixedTimeouts(root, ["--base", "HEAD"], () => {});
  for (const [name, , expected] of cases) {
    expect
      .soft(
        found
          .filter((message) => message.startsWith(`src/${name}.ts:`))
          .map((message) => Number(message.split(" ").at(-1)))
          .toSorted((a, b) => a - b),
        name,
      )
      .toEqual(expected);
  }
});

it("attributes Axios defaults to requests that inherit each field", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    ["unused", "", []],
    ["other-instance", "axios.create().get(url);", []],
    ["both", "const send=client.get; send(url);", [5000, 6000]],
    ["undefined", "client.get(url,{timeout:undefined,signal:void 0});", [5000, 6000]],
    ["disabled", "client.get(url,{timeout:0,signal:null});", []],
    ["null", "client.get(url,{timeout:null});", [6000]],
    ["numeric", "client.post(url,{signal:caller},{timeout:configured});", [6000]],
    ["signal", "client.post(url,{timeout:configured},{signal:caller});", [5000]],
    ["opaque", "client.get(url,{...overrides});", []],
    ["opaque-bag", "client.get(url,overrides);", []],
    ["escaped-bag", "const patch={}; configure(patch); client.get(url,patch);", []],
    [
      "escaped-before-reset",
      "const patch={}; configure(patch); patch.timeout=undefined; client.get(url,patch);",
      [5000],
    ],
    ["opaque-assign", "const patch={}; Object.assign(patch,overrides); client.get(url,patch);", []],
    ["optional", "client.get(url,fast ? {timeout:configured,signal:null} : {});", [5000, 6000]],
    [
      "nested",
      "const child=client.create({timeout:0}), alias=child; alias.create().get(url);",
      [6000],
    ],
    [
      "nested-undefined",
      "client.create({signal:null}).create({timeout:undefined}).get(url);",
      [5000],
    ],
    ["nested-opaque", "client.create(overrides).get(url);", []],
    [
      "reused",
      "client.get(url,{signal:null}); client.create().post(url); client.get(url);",
      [5000, 6000],
    ],
    ["mutate-timeout", "client.defaults.timeout=configured; client.get(url);", [6000]],
    ["mutate-signal", "client.defaults.signal=caller; client.get(url);", [5000]],
    ["replaced-method", "client.get=notify; client.get(url);", []],
  ] as const;
  const amount = [5000, 6000] as const;
  const expected = { blocked: [] as string[], advisory: [] as string[] };
  for (const [name, body, blocked] of cases) {
    const file = `src/${name}.ts`;
    write(
      file,
      'import axios from "axios";\nconst opts={timeout:5000,signal:AbortSignal.timeout(6000)}; const client=axios.create(opts);\n' +
        body,
    );
    for (const ms of amount) {
      expected[blocked.some((n) => n === ms) ? "blocked" : "advisory"].push(
        `${file}:2 fixed ${ms === 5000 ? "timeout" : "AbortSignal.timeout"}: ${ms}`,
      );
    }
  }
  const warnings: string[] = [];
  const found = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  expect.soft(found.toSorted()).toEqual(expected.blocked.toSorted());
  expect(warnings.toSorted()).toEqual(expected.advisory.toSorted());
});

it("classifies inherited Axios deadlines by the field that actually reaches each request", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const defaults = "{timeout:5000,signal:AbortSignal.timeout(6000)}";
  const assign = "const d=axios.defaults; d.timeout=5000; d.signal=AbortSignal.timeout(6000);";
  const setups = [
    ["default", assign + "const client=axios;"],
    ["instance", `const client=axios.create(${defaults});`],
    ["derived", `const parent=axios.create(${defaults}); const client=parent.create();`],
  ] as const;
  const cases = [
    ["always", "client.get(url);", [5000, 6000]],
    [
      "guarded-timeout",
      "client.get(url,cfg.timeoutMs===undefined ? {} : {timeout:cfg.timeoutMs});",
      [6000],
    ],
    [
      "guarded-signal",
      "const s=cfg.signal; const patch=s!=null ? {signal:s} : {}; client.get(url,{...patch});",
      [5000],
    ],
    [
      "field-choice",
      "const ms=cfg.timeoutMs; client.get(url,{timeout:ms===undefined ? undefined : ms,signal:ms!=null ? AbortSignal.timeout(ms) : undefined});",
      [],
    ],
    [
      "sibling",
      "client.get(url,cfg.signal===undefined ? {} : {timeout:cfg.timeoutMs,signal:cfg.signal});",
      [5000],
    ],
    [
      "independent",
      "client.get(url,fast ? {} : {timeout:cfg.timeoutMs,signal:cfg.signal});",
      [5000, 6000],
    ],
    [
      "reversed",
      "client.get(url,cfg.timeoutMs!==undefined ? {} : {timeout:cfg.timeoutMs});",
      [5000, 6000],
    ],
    [
      "short-spread",
      "const {timeoutMs:ms,signal}=cfg; client.get(url,{...(ms!==undefined && {timeout:cfg.timeoutMs}),...(cfg.signal!=null && {signal})});",
      [],
    ],
    [
      "nullish-field",
      "client.get(url,{timeout:cfg.timeoutMs ?? undefined,signal:cfg.signal ?? undefined});",
      [],
    ],
    [
      "independent-nullish",
      "const choice=useConfig ? cfg.timeoutMs : undefined; client.get(url,{timeout:choice ?? undefined,signal:null});",
      [5000],
    ],
    [
      "same-container",
      "const settings={duration:input,other:flag}; client.get(url,settings.other===undefined ? {} : {timeout:settings.duration});",
      [5000, 6000],
    ],
    [
      "compound",
      "client.get(url,(cfg.signal && cfg.timeoutMs)===undefined ? {} : {timeout:cfg.timeoutMs});",
      [5000, 6000],
    ],
    [
      "not-absence",
      "client.get(url,cfg.timeoutMs>1000 ? {} : {timeout:cfg.timeoutMs});",
      [5000, 6000],
    ],
    [
      "factory-guard",
      "client.create(cfg.timeoutMs===undefined ? {} : {timeout:cfg.timeoutMs}).get(url,{signal:null});",
      [],
    ],
    ["unrelated", "exec(cmd,{}); fetch(url);", []],
    ["disabled", "client.get(url,{timeout:0,signal:null});", []],
    ["opaque", "client.get(url,opts);", []],
  ] as const;
  const expected = new Map<string, readonly number[]>();
  const advisory = new Map<string, readonly number[]>();
  function fixture(name: string, body: string, blocked: readonly number[]) {
    const file = `src/${name}.ts`;
    write(file, 'import axios from "axios"; import {exec} from "node:child_process";\n' + body);
    expected.set(file, blocked);
  }
  for (const [owner, setup] of setups) {
    for (const [name, call, blocked] of cases) {
      const file = `src/${owner}-${name}.ts`;
      fixture(`${owner}-${name}`, setup + call, blocked);
      if (["guarded-timeout", "guarded-signal", "field-choice", "sibling"].includes(name)) {
        advisory.set(
          file,
          [5000, 6000].filter((ms) => !blocked.some((n) => n === ms)),
        );
      }
    }
  }
  for (const [owner, init] of [
    ["default", "const client=axios;"],
    ["created", "const client=axios.create();"],
  ]) {
    const set = "const d=client.defaults; d.timeout=5000; d.signal=AbortSignal.timeout(6000);";
    const send = "export function send(){return client.get(url)}";
    for (const [name, body, blocked] of [
      ["declaration", set + send, [5000, 6000]],
      ["arrow", set + "export const send=()=>client.get(url,{timeout:0});", [6000]],
      ["override", set + "export function send(signal){return client.get(url,{signal})}", [5000]],
      ["conditional", `if(flag){${set}}${send}`, []],
      ["late", send + set, []],
      ["hoisted", "send();" + set + send, []],
      ["opaque", set + "configure(d);" + send, []],
      ["shadowed", set + "export const send=(client)=>client.get(url);", []],
    ] as const) {
      fixture(`capture-${owner}-${name}`, init + body, blocked);
    }
  }
  fixture(
    "capture-forward-receiver",
    "const d=client.defaults; d.timeout=5000; const client=axios.create(); export const send=()=>client.get(url);",
    [],
  );
  fixture("source-after", "axios.get(url);" + assign, []);
  fixture(
    "source-snapshot",
    assign + "const child=axios.create(); d.timeout=7500; d.signal=null; child.get(url);",
    [5000, 6000],
  );
  fixture("source-shadow", assign + "function send(axios){axios.get(url);}", []);
  const warnings: string[] = [];
  const found = await findNewFixedTimeouts(root, ["--base", "HEAD"], (msg) => warnings.push(msg));
  for (const [messages, fixtures] of [
    [found, expected],
    [warnings, advisory],
  ] as const) {
    for (const [file, amounts] of fixtures) {
      expect
        .soft(
          messages
            .filter((hit) => hit.startsWith(file + ":"))
            .map((hit) => Number(hit.split(" ").at(-1)))
            .toSorted((a, b) => a - b),
          file,
        )
        .toEqual(amounts);
    }
  }
});

it("reads the last proven Axios defaults writes at each request or derived instance creation", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const setup = 'import axios from "axios"; const client=axios.create({timeout:1000});';
  const set = "client.defaults.timeout=2500; client.defaults.signal=AbortSignal.timeout(3500);";
  const get = "client.get(url);";
  const cases = [
    ["unused", set, []],
    ["prior", get + set, [1000]],
    ["inherits", set + get, [2500, 3500]],
    ["before-after", get + set + get, [1000, 2500, 3500]],
    ["overridden", set + "client.get(url,{timeout:0,signal:null});", []],
    [
      "undefined-request",
      set + "client.get(url,{timeout:undefined,signal:undefined});",
      [2500, 3500],
    ],
    ["reset", set + "client.defaults.timeout=undefined; client.defaults.signal=null;" + get, []],
    ["last", set + "client.defaults.timeout=4200; client.defaults.signal=caller;" + get, [4200]],
    [
      "aliased",
      "const other=client; const d=other.defaults; d.timeout=4000; d.signal=AbortSignal.timeout(4100); const send=client.get; send(url);",
      [4000, 4100],
    ],
    ["child-snapshot", "const child=client.create();" + set + "child.get(url);", [1000]],
    [
      "child-inherits",
      set + "const child=client.create(); client.defaults.timeout=4200; child.get(url);",
      [2500, 3500],
    ],
    ["other", set + "const client2=axios.create(); client2.get(url);", []],
    ["conditional", set + "if(flag){client.defaults.timeout=9;}" + get, [3500]],
    ["opaque", set + "Object.assign(client.defaults, options);" + get, []],
    ["opaque-after", set + get + "Object.assign(client.defaults, options);", [2500, 3500]],
    ["escaped", set + "configure(client.defaults);" + get, []],
    ["restored", set + "configure(client.defaults); client.defaults.timeout=4500;" + get, [4500]],
    [
      "shadowed",
      "function f(client){client.defaults.timeout=2500; client.get(url);}" + get,
      [1000],
    ],
  ] as const;
  for (const [name, body] of cases) {
    write(`src/${name}.ts`, setup + "\n" + body);
  }
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"]);
  for (const [name, , expected] of cases) {
    expect
      .soft(
        findings
          .filter((hit) => hit.startsWith(`src/${name}.ts:`))
          .map((hit) => Number(hit.split(" ").at(-1)))
          .toSorted((a, b) => a - b),
        name,
      )
      .toEqual(expected);
  }
});

it("compares staged and working signal debt by severity, amount and occurrence", async () => {
  const { root, write, git } = timeoutFixture();
  const file = "src/probe.ts";
  const existing =
    "const first=AbortSignal.timeout(5000), next=AbortSignal.timeout(5000);\nfetch(url,{signal:first});";
  write(file, existing);
  git("add", ".");
  git("commit", "-m", "base");
  write(file, existing + "\nfetch(url,{signal:next});");
  git("add", file);
  write(file, existing.replace("signal:first", "signal:next") + "\nfetch(other,{signal:next});");
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  expect
    .soft(await findNewFixedTimeouts(root, ["--staged"], warn))
    .toEqual([`${file}:1 fixed AbortSignal.timeout: 5000`]);
  expect
    .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"], warn))
    .toEqual([`${file}:1 fixed AbortSignal.timeout: 5000`]);
  expect(warnings).toEqual([]);
});

it("checks both fixed deadlines in the config consumed by Axios", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    ["config", "axios(BAG)", true],
    ["parameter", "function run(url){axios(url,BAG)}", true],
    ["template", "axios.default(`/items/${id}`,BAG)", true],
    ["expression", 'axios.request("/items/" + id,BAG)', true],
    ["typed-call", "declare function endpoint():string; axios(endpoint(),BAG)", true],
    ["string-method", "function run(url:string){axios(url.slice(1),BAG)}", true],
    ["string-conversion", "function run(url:string){axios.request(url.toString(),BAG)}", true],
    [
      "env-or",
      'const fallbackUrl="/status", url=process.env.STATUS_URL || fallbackUrl;axios(url,BAG)',
      true,
    ],
    [
      "env-bracket",
      'const env=process["env"], key="SERVICE", url=env[key] ?? "/health";axios.request(url,BAG)',
      true,
    ],
    [
      "env-method",
      'const {ENDPOINT:raw}=process.env;axios((raw?.trim() || "/health").slice(0),BAG)',
      true,
    ],
    [
      "env-import",
      'import {env as vars} from "node:process";axios(flag ? vars.A ?? "/a" : vars.B || "/b",BAG)',
      true,
    ],
    [
      "env-dynamic-fallback",
      "function send(fallbackUrl){const url=process.env.ENDPOINT || fallbackUrl;axios(url,BAG)}",
      true,
    ],
    ["mutable-env", 'let dest=process.env.STATUS_URL || "/status";axios(dest,BAG)', true],
    [
      "assigned-string",
      'let target; target=process.env.ENDPOINT?.trim() ?? "/items";axios.request(target,BAG)',
      true,
    ],
    ["mutable-config", "let url={url:path};axios(url,BAG)", false],
    ["mutable-opaque", "let url=choose();axios.request(url,BAG)", false],
    ["env-object-fallback", "const url=process.env.ENDPOINT || {url:path};axios(url,BAG)", false],
    ["env-opaque-fallback", "const url=process.env.ENDPOINT ?? choose();axios(url,BAG)", false],
    [
      "env-shadow",
      'function run(process){const url=process.env.PATH || "/fallback";axios(url,BAG)}',
      false,
    ],
    ["object-result", "const source={build(){return {url}}};axios(source.build(),BAG)", false],
    ["opaque-result", "declare function configOrUrl():unknown; axios(configOrUrl(),BAG)", false],
    ["created", "const make=axios.create, client=make(), send=client; send(url,BAG)", true],
    ["created-direct", "axios.create()(url,BAG)", true],
    ["method", "const send=axios.create().request; send(BAG,extra)", true],
    ["read", "axios.get(url,BAG)", true],
    ["write", "axios.patchForm(url,data,BAG)", true],
    ["query", "axios.query(url,data,BAG)", true],
    ["config-first", "axios.request(BAG,extra)", true],
    ["ignored", "axios({url},BAG)", false],
    ["ignored-alias", "const input={url}; axios.default(input,BAG)", false],
    ["typed-object", "function run(input:{url:string}){axios(input,BAG)}", false],
    ["union", "function run(input:string|{url:string}){axios(input,BAG)}", false],
    ["unknown", "function run(input:unknown){axios(input,BAG)}", false],
    ["constructed", "axios(new URL(path),BAG)", false],
    ["spread", "axios(...parts,BAG)", false],
    ["read-extra", "axios.get(url,options,BAG)", false],
    ["payload", "axios.post(url,BAG,options)", false],
    ["query-payload", "axios.query(url,BAG)", false],
    ["unrelated", "other.request(url,BAG)", false],
    ["shadow", "function run(axios){axios.create()(url,BAG)}", false],
  ] as const;
  const expected = { blocked: [] as string[], advisory: [] as string[] };
  for (const [name, code, blocks] of cases) {
    const file = `src/${name}.ts`;
    write(
      file,
      'import axios from "axios";' +
        code.replace("BAG", "{timeout:5000,signal:AbortSignal.timeout(6000)}"),
    );
    expected[blocks ? "blocked" : "advisory"].push(
      `${file}:1 fixed timeout: 5000`,
      `${file}:1 fixed AbortSignal.timeout: 6000`,
    );
  }
  const advisories: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    advisories.push(message),
  );
  expect.soft(findings.toSorted()).toEqual(expected.blocked.toSorted());
  expect(advisories.toSorted()).toEqual(expected.advisory.toSorted());
});

it("reads the actual positive duration operand of shell timeout", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    ["timeout 30 curl url", ["30"]],
    ["timeout '30s' curl url", ["30s"]],
    [
      'env -- /usr/bin/timeout -s TERM --kill-after 9s -- "1.5m" curl url',
      ["1.5m", "--kill-after 9s"],
    ],
    ["env -S 'printf %s' timeout 30s worker", []],
    ["env --split-string='printf %s' timeout 30s worker", []],
    ["env -iS'printf %s' timeout 30s worker", []],
    ['env -S "$split" timeout 30s worker', []],
    ["env --split-string '${COMMAND}' timeout 30s worker", []],
    ["env -u VAR -S 'timeout -s TERM' 30s worker", ["30s"]],
    ["env --split-string='timeout 30s' worker", ["30s"]],
    ["env -S 'NODE_ENV=production LOG_LEVEL=warn' timeout 30s worker", ["30s"]],
    ["env -S '-i -u STALE KEY=value timeout -k 2s' 31s worker", ["31s", "--kill-after 2s"]],
    ["env --split-string='-u STALE' KEY=value timeout 32s worker", ["32s"]],
    ["env -iS'-- KEY= timeout 33s' worker", ["33s"]],
    ["env -S 'KEY=value printf %s' timeout 30s worker", []],
    ["env -S '-u timeout printf %s' timeout 30s worker", []],
    ["env -S 'KEY=value -i' timeout 30s worker", []],
    ["env -S 'KEY=one\\_two timeout' 30s worker", []],
    ["env -iStimeout 30s worker", ["30s"]],
    ["timeout -k2s --signal=TERM .5h curl url", [".5h", "--kill-after 2s"]],
    ["2>log timeout 2>err -s 2 3>trace -- 0.5s 4>out curl url", ["0.5s"]],
    ["timeout 1d timeout -k 3 2s worker", ["1d", "2s", "--kill-after 3"]],
    ["sh -c 'timeout --kill-after=4s 0.5s worker'", ["0.5s", "--kill-after 4s"]],
    ["timeout 0.0s worker; timeout -k 8 0 worker", []],
    ['timeout -s 9 -k 5s "$budget" curl url', ["--kill-after 5s"]],
    ['timeout >30s "$budget" worker', []],
    ["printf '%s' 'timeout 30s curl url'; command -v timeout 3d", []],
    ["timeout --version 20 worker; timeout --help 15 worker", []],
    ["bash ./render.sh -c 'timeout 30s worker'", []],
    ["bash -e ./render.sh --read-timeout-ms=42", []],
    ["bash -- ./render.sh -c 'timeout 30s worker'", []],
    ["bash - ./render.sh --read-timeout-ms=42 -c 'timeout 30s worker'", []],
    ["sh -c 'echo ok' name --read-timeout-ms=42 -c 'timeout 30s worker'", []],
    ["bash -o -c 'timeout 30s worker'", []],
    ["bash -O -c 'timeout 30s worker'", []],
    ["bash --rcfile -c ./render.sh --read-timeout-ms=42", []],
    ["bash -cZ 'timeout 30s worker'", []],
    ["env bash --noprofile -lc 'timeout 31s worker'", ["31s"]],
    ["bash -o pipefail -O extglob -c 'timeout 32s worker'", ["32s"]],
    ["bash -co pipefail 'timeout 33s worker'", ["33s"]],
    ["bash -c -e 'timeout 34s worker'", ["34s"]],
    ["env sh -c \"bash -ec 'timeout 35s worker'\"", ["35s"]],
    ["bash -nc 'timeout 30s worker'", []],
    ["bash -cn 'timeout 30s worker'", []],
    ["bash -c -n -- 'timeout 30s worker' +n", []],
    ["bash -o noexec +n -c 'timeout 30s worker' -n", ["30s"]],
    ["bash -n +o noexec -ec 'timeout 30s worker'", ["30s"]],
    ["bash -nc +n -- 'timeout 30s worker'", ["30s"]],
    ["bash -n +n -o noexec -c 'timeout 30s worker'", []],
    ["bash +n ./render.sh -c 'timeout 30s worker'", []],
    ["timeout 30s; timeout 12ms worker", []],
  ] as const;
  write("scripts/probe.sh", cases.map(([line]) => line).join("\n"));
  write(
    "Dockerfile",
    'RUN timeout -s TERM 30s curl url\nRUN ["timeout","-k","30s","1m","worker"]\nRUN echo "timeout 20s worker"',
  );
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"]);
  expect(findings).toEqual([
    "Dockerfile:1 fixed timeout 30s",
    "Dockerfile:2 fixed timeout 1m",
    "Dockerfile:2 fixed timeout --kill-after 30s",
    ...cases.flatMap(([, values], i) =>
      values.map((value) => `scripts/probe.sh:${i + 1} fixed timeout ${value}`),
    ),
  ]);
});

it("keeps the Bun download connection and transfer limits when only its retry cap changes", async () => {
  const { root, write, git } = timeoutFixture();
  const file = "scripts/stage-openclaw-bun.sh";
  const before = [
    "time curl --fail --location \\",
    "  --connect-timeout 15 --max-time 30 --retry 2 --retry-max-time 60 \\",
    "  --output release.json https://example.test/bun/release.json",
    "",
  ].join("\n");
  const cap = "--retry-max-time 60";
  const line = before.split("\n").findIndex((row) => row.includes(cap)) + 1;
  expect(line).toBeGreaterThan(0);
  write(file, before);
  git("add", ".");
  git("commit", "-m", "base");
  for (const [replacement, hits] of [
    ['--retry-max-time "$retry_budget"', []],
    ["--retry-max-time 61", ["--retry-max-time 61"]],
  ] as const) {
    write(file, before.replace(cap, replacement));
    expect
      .soft(await findNewFixedTimeouts(root, ["--base", "HEAD"]))
      .toEqual(hits.map((hit) => `${file}:${line} fixed ${hit}`));
  }
});

it("fails the timeout check only for a new fixed cap on configurable curl retries", () => {
  const { root, write, git } = timeoutFixture();
  const file = "scripts/download.sh";
  const flags = '--connect-timeout 15 --max-time 30 --retry "${RETRIES:-2}"';
  write(file, `curl ${flags} target`);
  git("add", ".");
  git("commit", "-m", "base");
  for (const [cap, status, stderr] of [
    [
      "60",
      1,
      "scripts/download.sh:1 fixed --retry-max-time 60\n" +
        "Pass the user's timeout through; keep numbers as defaults only. See CONTRIBUTING.md#configurable-timeouts.\n",
    ],
    ['"$budget"', 0, ""],
    ["0", 0, ""],
  ] as const) {
    write(file, `curl ${flags} --retry-max-time ${cap} target`);
    const result = spawnSync(
      resolveTestNodeExecPath(),
      [
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        fileURLToPath(new URL("../../scripts/check-configurable-timeouts.mts", import.meta.url)),
        "--base",
        "HEAD",
      ],
      { cwd: root, env: createNestedGitEnv(), encoding: "utf8" },
    );
    expect.soft({ status: result.status, stderr: result.stderr, stdout: result.stdout }).toEqual({
      status,
      stderr,
      stdout: "",
    });
  }
});

it("counts named shell deadlines by command, option, duration and request", async () => {
  const { root, write, git } = timeoutFixture();
  const budgets = "--connect-timeout 2.5 --expect100-timeout 0.5 --happy-eyeballs-timeout-ms 50";
  const curl = (flags: string, target = "target") => `curl ${flags} ${target}`;
  const retry = (cap: string, count = "2") => `--retry ${count} --retry-max-time ${cap}`;
  const cases = [
    [
      "retry-cap-configured",
      curl(`${budgets} --max-time 8 ${retry("6")}`),
      curl(`-m8 ${retry('"$budget"')} ${budgets}`),
    ],
    [
      "retry-cap-added",
      curl(`${budgets} -m8 --retry 2`),
      curl(`--max-time 8 ${retry("0.25")} ${budgets}`),
      ["--retry-max-time 0.25"],
    ],
    [
      "retry-cap-active-roles",
      "",
      curl(`${budgets} -m8 ${retry("6")}`),
      [
        "--connect-timeout 2.5",
        "--expect100-timeout 0.5",
        "--happy-eyeballs-timeout-ms 50",
        "-m8",
        "--retry-max-time 6",
      ],
    ],
    [
      "retry-cap-last",
      curl(retry("2.5")),
      curl("--retry-max-time 1 --retry 0 --retry-max-time=002.500 --retry=02"),
    ],
    ["retry-cap-zero", "", curl(retry("2") + " --retry-max-time=0.00")],
    ["retry-cap-configured-last", "", curl(retry("2") + ' --retry-max-time="$budget"')],
    ["retry-disabled", "", curl("--retry-max-time 2")],
    ["retry-count-zero", "", curl(retry("2") + " --retry=0")],
    [
      "retry-count-enabled",
      curl("-m8 " + retry("2", "0")),
      curl("--retry-max-time 2 --max-time 8 --retry 1"),
      ["--retry-max-time 2"],
    ],
    ["retry-count-configured", "", curl(retry("2", '"$count"')), ["--retry-max-time 2"]],
    ["retry-count-only", curl(retry("2")), curl('--retry-max-time=2 --retry="${RETRIES:-2}"')],
    [
      "retry-count-cleanup",
      curl("-m8 --retry=$count --retry-max-time=2"),
      curl('--retry=$count --retry-max-time="$budget" -m8'),
    ],
    [
      "retry-count-configured-last",
      "",
      curl("--retry 0 --retry-max-time=3 --retry=$count"),
      ["--retry-max-time=3"],
    ],
    ["retry-count-disabled-last", "", curl("--retry=$count --retry-max-time=3 --retry 0")],
    ["retry-count-invalid-last", "", curl("--retry=$count --retry-max-time=3 --retry=bad")],
    ["retry-count-literal", "", curl("--retry='$count' --retry-max-time=3")],
    ["retry-count-escaped", "", curl("--retry=\\$count --retry-max-time=3")],
    [
      "retry-count-expanded",
      "",
      curl('--retry="${RETRIES:-2}" --retry-max-time=3'),
      ["--retry-max-time=3"],
    ],
    ["retry-count-next", "", curl("--retry=$count", "first") + " -: --retry-max-time=3 second"],
    ["retry-not-a-period", "", curl(retry("2m"))],
    ["retry-not-a-count", "", curl(retry("2", "1.5"))],
    [
      "retry-cap-moved",
      curl(retry("2"), "first") + " --next --retry 2 second",
      curl("--retry 2", "first") + " -: " + retry("2") + " second",
      ["--retry-max-time 2"],
    ],
    ["retry-count-reset", "", curl("--retry 2", "first") + " --next --retry-max-time 2 second"],
    [
      "retry-cap-duplicate",
      curl(retry("2")),
      curl(retry("2")) + " --next --retry=2 --retry-max-time=2 target",
      ["--retry-max-time=2"],
    ],
    ["retry-cap-role", curl("--retry 2 -m2"), curl(retry("2")), ["--retry-max-time 2"]],
    [
      "retry-cap-payload",
      "",
      curl("--retry 2 -H '--retry-max-time=2' --data '--retry-max-time=3' -- --retry-max-time=4"),
    ],
    ["retry-count-payload", "", curl("-d '--retry=2' --retry-max-time 2 -- --retry=3")],
    ["curl", "curl --max-time 120 target", 'curl "--max-time=00120.000" target'],
    ["curl-reverse", 'curl -m"120.0" target', "curl --max-time 120 target"],
    ["curl-short-only", "", "curl -m2.50 target", ["-m2.50"]],
    ["curl-bundle", "curl -fsS --max-time 120 target", "curl -fsSm120.00 target"],
    ["curl-bundle-request", "curl -m2 target", "curl -Im2 target", ["-Im2"]],
    ["curl-enabled", "curl -m2 --max-time 0 target", "curl --max-time 2 target", ["--max-time 2"]],
    ["curl-after-configured", 'curl --max-time 2 -m"$budget" target', "curl -m2 target", ["-m2"]],
    [
      "curl-disabled",
      "",
      'curl --max-time 2 -m0 --connect-timeout 3 --connect-timeout "$connect" target',
    ],
    [
      "curl-final",
      "",
      "curl -m2 --connect-timeout=3 --max-time 4.00 target",
      ["--connect-timeout=3", "--max-time 4.00"],
    ],
    [
      "curl-independent",
      "curl -m2 first --next -m2 -m0 first",
      "curl --max-time=2.0 first -: -m2 first",
      ["-m2"],
    ],
    ["curl-remote-zero", "", "curl --max-time 2 -Rm0 -o artifact target"],
    ["curl-remote-configured", "", 'curl -m2 -Rm"$budget" target'],
    ["curl-remote-positive", "", "curl -Rm2 -o artifact target", ["-Rm2"]],
    ["curl-bundle-split", "curl -aR --max-time=2 target", "curl -aRm 2.0 target"],
    ["curl-switch-words", "curl -R -s --max-time 2 target", "curl -Rsm2.0 target"],
    ["curl-switch-bundle", "curl -Rs -m2 target", "curl -R -sm2 target"],
    ["curl-append-switch", "", "curl -a -m2 target", ["-m2"]],
    ["curl-remote-identity", "curl -Rm2 target", "curl -m2 target", ["-m2"]],
    ["curl-bundle-data", "", "curl -RH -Rm2 -Rd:m3 -Rm4 -- -Rm8 target", ["-Rm4"]],
    ["curl-output-marker", "", "curl -Ro -- -Rm 3 target", ["-Rm 3"]],
    ["curl-next-operand", "curl -m2 -RH --next target", "curl -RH --next -m2 target"],
    [
      "curl-next-with-prefix",
      "curl -m2 first -R --next -m3 second",
      "curl -m2 first -R:m8 -m3 second",
    ],
    ["curl-next-bundle-boundary", "", "curl -Rm2 first -R: -Rm0 second", ["-Rm2"]],
    ["curl-overridden-bundle", "curl -Im2 -m0 target", "curl --max-time 0 -Im2 target", ["-Im2"]],
    [
      "generic-marker",
      "",
      "rg --fixed-strings -- '--timeout-ms=200' config.txt",
      [],
      ["--timeout-ms=200"],
    ],
    ["known-marker-operand", "", "curl --header -- --max-time=2 target", ["--max-time=2"]],
    [
      "generic-operand",
      "",
      "helper --profile prod --read-timeout-ms=200 target",
      ["--read-timeout-ms=200"],
    ],
    [
      "transfer",
      "curl --max-time 2 first --next second",
      "curl first --next --max-time 2 second",
      ["--max-time 2"],
    ],
    ["other-transfer", "curl --max-time 2 first --next second", "curl -m2.0 first -: other"],
    [
      "curl-connect",
      "curl --connect-timeout=0.125 target",
      "curl --connect-timeout '00.1250' target",
    ],
    ["curl-expect", "curl --expect100-timeout 2.5 target", "curl --expect100-timeout=02.50 target"],
    [
      "curl-ms",
      "curl --happy-eyeballs-timeout-ms 050 target",
      "curl --happy-eyeballs-timeout-ms=50 target",
    ],
    ["wget", "wget --timeout=30 target", "wget -T '.50m' target"],
    ["wget-reverse", "wget -T.125h target", "wget --timeout=450.000 target"],
    ["wget-short-only", "", "wget -T2m target", ["-T2m"]],
    ["wget-bundle", "wget -q --timeout 30 target", "wget -qT.5m target"],
    ["wget-zero-override", "", "wget -T30 -T0 target"],
    ["wget-bundle-split", "wget -xS --timeout=30 target", "wget -xST .5m target"],
    ["wget-switch-words", "wget -x -S --timeout=30 target", "wget -xST30 target"],
    ["wget-bundle-positive", "", "wget -xST30 target", ["-xST30"]],
    ["wget-bundle-data", "", "wget -qO -T2 -qAT3 -xT4 -- -T8 target", ["-xT4"]],
    ["wget-bundle-configured", "", 'wget --timeout=30 -xT"$budget" target'],
    [
      "wget-general-last",
      "",
      "wget --read-timeout=2 --connect-timeout 3 --dns-timeout=4 -qT5 target",
      ["-qT5"],
    ],
    [
      "wget-mixed-phases",
      "",
      'wget -T30 --dns-timeout=0 --read-timeout "$read" --connect-timeout=4 target',
      ["--connect-timeout=4"],
    ],
    [
      "wget-broad-still-active",
      "",
      'wget -T30 --read-timeout=4 --connect-timeout "$connect" target',
      ["-T30", "--read-timeout=4"],
    ],
    [
      "wget-configured-general",
      "",
      'wget --dns-timeout=3 --timeout "$budget" --connect-timeout 4 target',
      ["--connect-timeout 4"],
    ],
    ["wget-role-narrowed", "wget -T30 target", "wget -T.5m --dns-timeout=0 target"],
    [
      "wget-explicit-surviving-role",
      "wget -T30 --dns-timeout=0 --connect-timeout=0 target",
      "wget --read-timeout=.5m target",
    ],
    [
      "wget-role-expanded",
      "wget -T30 --dns-timeout=0 target",
      "wget --timeout 30 target",
      ["--timeout 30"],
    ],
    [
      "wget-role-changed",
      "wget -T30 --dns-timeout=0 target",
      "wget -T30 --read-timeout=0 target",
      ["-T30"],
    ],
    ["wget-bundle-request", "wget -xT5 target", "wget -qT5 target", ["-qT5"]],
    ...["read", "dns", "connect"].map(
      (phase) =>
        [
          "wget-" + phase,
          "wget --" + phase + "-timeout=1.5m target",
          "wget --" + phase + "-timeout 90.0 target",
        ] as const,
    ),
    [
      "openclaw",
      "openclaw proxy validate --timeout-ms 0120",
      'openclaw proxy validate --timeout-ms="120"',
    ],
    [
      "subcommand",
      "openclaw devices list --timeout 500",
      "openclaw users list --timeout 500",
      ["--timeout 500"],
    ],
    [
      "explicit-unit",
      "helper --read-timeout-ms=0120 target",
      "helper --read-timeout-ms 120 target",
    ],
    [
      "changed-unit",
      "helper --read-timeout-ms=120 target",
      "helper --read-timeout-seconds=120 target",
      ["--read-timeout-seconds=120"],
    ],
    [
      "curl-not-minutes",
      "curl --max-time 2m target",
      "curl --max-time 120 target",
      ["--max-time 120"],
    ],
    [
      "integer-only",
      "openclaw proxy validate --timeout-ms 2.0",
      "openclaw proxy validate --timeout-ms 2",
      ["--timeout-ms 2"],
    ],
    [
      "invalid-option-value",
      "",
      "openclaw proxy validate --timeout-ms 2.5",
      [],
      ["--timeout-ms 2.5"],
    ],
    [
      "precise",
      "wget --read-timeout 0.00000000000000000001 target",
      "wget --read-timeout=0.00000000000000000002 target",
      ["--read-timeout=0.00000000000000000002"],
    ],
    [
      "amount",
      "curl --connect-timeout 10 --max-time 120 target",
      "curl --connect-timeout=10.0 --max-time 121.00 target",
      ["--max-time 121.00"],
    ],
    [
      "option",
      "curl --max-time 2 target",
      "curl --connect-timeout 2 target",
      ["--connect-timeout 2"],
    ],
    [
      "binary",
      "/opt/one/curl --max-time 2 target",
      "/opt/two/curl --max-time 2 target",
      ["--max-time 2"],
    ],
    [
      "command",
      "wget --connect-timeout 2 target",
      "curl --connect-timeout 2 target",
      ["--connect-timeout 2"],
    ],
    [
      "request",
      "curl --max-time 2 -X GET target",
      "curl --max-time 2 -X POST target",
      ["--max-time 2"],
    ],
    ["target", "wget --timeout=3 '$target'", 'wget --timeout=3 "$target"', ["--timeout=3"]],
    ["count", "curl --max-time 2 target", "curl --max-time=2.0 target; curl -m2 target", ["-m2"]],
    ["occurrence", "wget --timeout=60 target", "wget --timeout=1m --timeout=60.0 target"],
    [
      "wget-independent-occurrence",
      "wget --timeout=60 target",
      "wget --timeout=1m target; wget --timeout=60.0 target",
      ["--timeout=60.0"],
    ],
    ["zero", "wget --timeout=0 target", "wget -T.000m target; curl -m0.0 target"],
    ["new-from-zero", "wget -T0 target", "wget --timeout=1 target", ["--timeout=1"]],
    [
      "wrapper",
      "timeout -k2 3 sh -c 'curl -m2 target'",
      "timeout -k2s 3s sh -c 'curl --max-time=3.0 target'",
      ["--max-time=3.0"],
    ],
    [
      "env-split-spelling",
      "timeout 3 env -S 'curl -m2' target",
      "timeout 3 env -S 'curl --max-time 2.0' target",
    ],
    [
      "env-split-wrappers",
      "timeout -k5 9 timeout 3 env -iS'KEY=value curl -m2' target",
      "timeout -k5 9 timeout 3 env -i KEY=value curl --max-time 2.0 target",
    ],
    [
      "env-split-script",
      `timeout 3 sh -c "env --split-string='curl -m2' target"`,
      `timeout 3 sh -c "env --split-string='curl --max-time 2.0' target"`,
    ],
    [
      "env-split-option",
      "timeout 3 env -iS'curl -m2' target",
      "timeout 3 env -S 'curl -m2' target",
      ["timeout 3"],
    ],
    [
      "env-split-assignment",
      "timeout 3 env --split-string='KEY=one curl -m2' target",
      "timeout 3 env --split-string='KEY=two curl -m2' target",
      ["timeout 3"],
    ],
    [
      "env-split-opaque",
      'timeout 3 env -S "$first" target',
      'timeout 3 env -S "$second" target',
      ["timeout 3"],
    ],
    [
      "env-split-quoted-target",
      "timeout 3 env -S 'curl -m2' '$target'",
      `timeout 3 env -S 'curl --max-time 2.0' "$target"`,
      ["timeout 3", "--max-time 2.0"],
    ],
    [
      "env-split-target",
      "timeout -k2 3 env -S 'curl -m2' first",
      "timeout -k2 3 env -S 'curl -m2' other",
      ["timeout 3", "timeout --kill-after 2", "-m2"],
    ],
    [
      "wrapper-binary",
      "/opt/one/timeout -k2 3 curl -m2 target",
      "/opt/two/timeout -k2 3 curl -m2 target",
      ["timeout 3", "timeout --kill-after 2"],
    ],
    [
      "data",
      "curl -H '--max-time=2' target",
      "curl -H '--max-time=3' -- '--max-time=4'",
      [],
      ["--max-time=3", "--max-time=4"],
    ],
  ] as const;
  const docker = "RUN curl -fsSL --connect-timeout 10 --max-time 120 target";
  write("Dockerfile", docker + '\nCMD ["wget","--timeout=60","target"]');
  for (const [name, before] of cases) {
    write("scripts/" + name + ".sh", before);
  }
  git("add", ".");
  git("commit", "-m", "base");
  write("Dockerfile", docker.replace("120", "120.0") + '\nCMD ["wget","-T","1m","other"]');
  for (const [name, , after] of cases) {
    write("scripts/" + name + ".sh", after);
  }
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (hit) =>
    warnings.push(hit),
  );
  const expected = (column: 3 | 4) =>
    cases.flatMap((row) =>
      (row[column] ?? []).map((label) => "scripts/" + row[0] + ".sh:1 fixed " + label),
    );
  expect.soft(findings.toSorted()).toEqual(["Dockerfile:2 fixed -T 1m", ...expected(3)].toSorted());
  expect(warnings.toSorted()).toEqual(expected(4).toSorted());
});

it("compares shell deadlines independently and blocks direct PowerShell download deadlines", async () => {
  const { root, write, git } = timeoutFixture();
  const run = (duration: string) => `timeout ${duration} worker`;
  const cases = [
    [
      "scripts/lib/android-screenshot-diagnostics.sh",
      "timeout --kill-after=2s 3s worker",
      "timeout --kill-after=2s 4s worker",
    ],
    ["scripts/new.sh", "", run("11"), ["1 fixed timeout 11"]],
    ["scripts/unchanged.sh", run("7"), run("7") + " # unchanged"],
    ["scripts/seconds.sh", run("30"), run("30s")],
    ["scripts/minutes.sh", run("60.00s"), run('"01.000m"')],
    ["scripts/hours.sh", run("'001.50h'"), run("90m")],
    ["scripts/days.sh", run(".125d"), run("03.h")],
    ["scripts/fraction.sh", run(".00000000000000000003m"), run(".0000000000000000018s")],
    [
      "scripts/changed.sh",
      run("9007199254740992.001s"),
      run("9007199254740992.002s"),
      ["1 fixed timeout 9007199254740992.002s"],
    ],
    [
      "scripts/duplicate.sh",
      run("2m"),
      run("120s") + "\n" + run("2.00m"),
      ["2 fixed timeout 2.00m"],
    ],
    [
      "scripts/transferred.sh",
      "timeout 60 fetch\ntimeout 2m build",
      'timeout "$config" fetch\ntimeout 1m build',
      ["2 fixed timeout 1m"],
    ],
    [
      "scripts/reordered.sh",
      "timeout 60 fetch\ntimeout 2m build",
      'timeout "120s" "build"\ntimeout 1m \'fetch\'',
    ],
    [
      "scripts/repeated.sh",
      "timeout 60 fetch\ntimeout 60 build\ntimeout 60 build",
      "timeout 1m build\ntimeout 1m build\ntimeout 1m build",
      ["3 fixed timeout 1m"],
    ],
    [
      "scripts/paths.sh",
      "timeout 60 ./release/build",
      "timeout 1m ./debug/build",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/redirect.sh",
      "timeout 60 ./jobs/fetch >out --format json",
      'timeout 1m >new "./jobs/fetch" --format "json"',
    ],
    [
      "scripts/argv.sh",
      "timeout 60 runner 'fetch task'",
      "timeout 1m runner fetch task",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/script.sh",
      'timeout 60 sh "./fetch task.sh"',
      "timeout 1m sh './build task.sh'",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/wrapped.sh",
      "timeout 60 env -i sh -c 'command fetch'",
      "timeout 1m env -i sh -c 'command build'",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/dispatch.sh",
      "timeout 60 sh -c '\"$@\"' command fetch",
      "timeout 1m sh -c '\"$@\"' command build",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/quoted.sh",
      'timeout 60 env -i sh -c "command fetch"',
      "timeout 1m 'env' -i sh -c 'command fetch'",
    ],
    ["scripts/dynamic.sh", 'timeout 60 "$fetch"', 'timeout 1m "$build"', ["1 fixed timeout 1m"]],
    ["scripts/literal.sh", "timeout 60 '$target'", 'timeout 1m "$target"', ["1 fixed timeout 1m"]],
    ["scripts/unchanged-expression.sh", 'timeout 60 "$target"', 'timeout 1m "$target"'],
    ["scripts/glob.sh", "timeout 60 './jobs/*'", "timeout 1m ./jobs/*", ["1 fixed timeout 1m"]],
    ["scripts/remove-outer.sh", "timeout 120 timeout 60 fetch", "timeout 60 fetch"],
    [
      "scripts/shell-body-units.sh",
      "timeout 120 sh -c 'timeout 60 fetch'",
      "timeout 120 sh -c 'timeout 1m fetch'",
    ],
    [
      "scripts/shell-body-changed.sh",
      "timeout 120 sh -c 'timeout 60 fetch'",
      "timeout 2m sh -c 'timeout 61 fetch'",
      ["1 fixed timeout 61"],
    ],
    [
      "scripts/shell-body-removed.sh",
      "timeout 120 sh -c 'timeout 60 fetch'",
      "timeout 2m sh -c 'fetch'",
    ],
    [
      "scripts/shell-body-target.sh",
      "timeout 120 sh -c 'timeout 60 fetch'",
      "timeout 2m sh -c 'timeout 1m build'",
      ["1 fixed timeout 2m", "1 fixed timeout 1m"],
    ],
    [
      "scripts/ps-argument.ps1",
      "",
      [
        "Invoke-WebRequest -Uri ($baseUri + '/index.json') -TimeoutSec 30",
        "$r = Invoke-RestMethod -Headers @{Accept='application/json'} -TimeoutSec 31",
        "Invoke-WebRequest -Body @{message='-TimeoutSec 32'} -TimeoutSec 33",
        "Write-Output ('Invoke-WebRequest -TimeoutSec 34')",
        "Invoke-WebRequest -Body (Format-Example -TimeoutSec 35)",
      ].join("\n"),
      ["1 fixed -TimeoutSec 30", "2 fixed -TimeoutSec 31", "3 fixed -TimeoutSec 33"],
      ["3 fixed -TimeoutSec 32", "4 fixed -TimeoutSec 34", "5 fixed -TimeoutSec 35"],
    ],
    ["scripts/nested.sh", "timeout 120 timeout 60 fetch", "timeout 2m timeout 1m fetch"],
    [
      "scripts/configured-inner.sh",
      "timeout 120 timeout -s TERM 60 fetch",
      'timeout 2m timeout -s TERM "$configured" fetch',
    ],
    ["scripts/disabled-inner.sh", "timeout 120 timeout 60 fetch", "timeout 120 timeout 0s fetch"],
    ["scripts/removed-inner.sh", "timeout 120 timeout 60 fetch", "timeout 120 fetch"],
    [
      "scripts/added-inner.sh",
      "timeout 120 fetch",
      "timeout 120 timeout 60 fetch",
      ["1 fixed timeout 60"],
    ],
    [
      "scripts/changed-inner.sh",
      "timeout 120 timeout 60 fetch",
      "timeout 120 timeout 90 fetch",
      ["1 fixed timeout 90"],
    ],
    [
      "scripts/changed-outer.sh",
      "timeout 120 timeout 60 fetch",
      "timeout 90 timeout 60 fetch",
      ["1 fixed timeout 90"],
    ],
    [
      "scripts/reordered-nested.sh",
      "timeout 120 timeout 60 fetch\ntimeout 90 timeout 30 build",
      'timeout 90 timeout 0 build\ntimeout 120 timeout "$configured" fetch',
    ],
    [
      "scripts/kill-added.sh",
      "timeout 30s worker",
      "timeout -s TERM -k '30s' 30s worker",
      ["1 fixed timeout --kill-after 30s"],
    ],
    ["scripts/kill-removed.sh", "timeout --kill-after=30s 30s worker", "timeout 30s worker"],
    [
      "scripts/kill-units.sh",
      "timeout --kill-after=60 -s TERM 30s worker",
      'timeout --signal TERM -vk"1m" -- 30 worker',
    ],
    [
      "scripts/kill-swapped.sh",
      "timeout -k 5s 30s worker",
      "timeout -k 30s 5s worker",
      ["1 fixed timeout 5s", "1 fixed timeout --kill-after 30s"],
    ],
    [
      "scripts/kill-changed.sh",
      'timeout -k10s 30s gh api "$endpoint"',
      'timeout --kill-after="20s" 30s gh api "$endpoint"',
      ["1 fixed timeout --kill-after 20s"],
    ],
    [
      "scripts/kill-primary.sh",
      "timeout -k 5s 30s worker",
      "timeout -k5 31s worker",
      ["1 fixed timeout 31s"],
    ],
    [
      "scripts/kill-configured.sh",
      'timeout -k "$grace" "$budget" worker',
      'timeout --kill-after "2s" "$budget" worker',
      ["1 fixed timeout --kill-after 2s"],
    ],
    [
      "scripts/kill-disabled.sh",
      "timeout 10s worker",
      "timeout -k2s 00.0m worker; timeout -k0.0s 10s worker",
    ],
    [
      "scripts/kill-overridden.sh",
      "timeout 30s worker",
      'timeout -k5s --kill-after="$grace" 30s worker',
    ],
    [
      "scripts/kill-transferred.sh",
      "timeout -k8 30s build\ntimeout 30s fetch",
      "timeout 30s build\ntimeout -k8 30s fetch",
      ["2 fixed timeout --kill-after 8"],
    ],
    [
      "scripts/kill-duplicate.sh",
      'env sh -c "timeout -k2 30s worker"; timeout 30s worker',
      'env sh -c "timeout -k2 30s worker"; timeout -k2 30s worker',
      ["1 fixed timeout --kill-after 2"],
    ],
    [
      "scripts/kill-nested.sh",
      "timeout -k8s 1m sh -c 'timeout -k2s 30s worker'",
      "timeout -k8s 60s sh -c 'timeout -k3s 30s worker'",
      ["1 fixed timeout --kill-after 3s"],
    ],
    ["scripts/wrapper-options.sh", "timeout -v -- 60 fetch", "timeout 1m fetch"],
    [
      "scripts/invalid-inner.sh",
      "timeout 120 timeout not-a-duration fetch",
      "timeout 2m fetch",
      ["1 fixed timeout 2m"],
    ],
    [
      "scripts/nested-wrapper.sh",
      "timeout 120 /opt/one/timeout 60 fetch",
      "timeout 2m /opt/two/timeout 1m fetch",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/nested-operation.sh",
      "timeout 120 timeout 60 fetch arg",
      "timeout 2m timeout 1m fetch new-arg",
      ["1 fixed timeout 2m", "1 fixed timeout 1m"],
    ],
    [
      "scripts/nested-dispatch.sh",
      "timeout 120 timeout 60 env MODE=one fetch",
      "timeout 2m timeout 1m env MODE=two fetch",
      ["1 fixed timeout 2m", "1 fixed timeout 1m"],
    ],
    [
      "scripts/nested-data.sh",
      "timeout 120 echo timeout 60 fetch",
      "timeout 2m echo timeout 1m fetch",
      ["1 fixed timeout 2m"],
    ],
    [
      "scripts/duration-data.sh",
      "timeout 60 printf '%s' 60s",
      "timeout 1m printf '%s' 1m",
      ["1 fixed timeout 1m"],
    ],
    [
      "scripts/word-parts.sh",
      'timeout 60 ./jobs/f"et"ch one\\ two "\\$value"',
      "timeout 1m './jobs/fetch' 'one two' '$value'",
    ],
    ["scripts/owner.sh", "curl --max-time 60 example.test", run("1m"), ["1 fixed timeout 1m"]],
    ["scripts/promoted.sh", "echo 'timeout 60 worker'", run("60"), ["1 fixed timeout 60"]],
    ["scripts/invalid.sh", "", "timeout 12ms worker; timeout .0m worker; timeout 0 worker"],
    [
      "Dockerfile",
      [
        "RUN timeout 60 worker",
        "RUN timeout 60 env fetch",
        'RUN ["timeout","60","$target"]',
        "RUN timeout 60 './jobs/*'",
      ].join("\n"),
      [
        'RUN ["timeout","1m","worker"]',
        'RUN ["timeout","1m","env","build"]',
        'RUN timeout 1m "$target"',
        'RUN ["timeout","1m","./jobs/*"]',
      ].join("\n"),
      ["2 fixed timeout 1m", "3 fixed timeout 1m"],
    ],
    [
      "scripts/continued.ps1",
      "",
      [
        "Invoke-RestMethod -Uri https://example.test/a?b=c `",
        "  -TimeoutSec 50",
        "Write-Output `",
        "  Invoke-RestMethod -TimeoutSec 51",
        "$sample = {",
        "  @'",
        "}",
        "'@",
        "  Invoke-RestMethod -TimeoutSec 52",
        "}",
      ].join("\r\n"),
      ["2 fixed -TimeoutSec 50"],
      ["4 fixed -TimeoutSec 51", "9 fixed -TimeoutSec 52"],
    ],
    [
      "scripts/continued-value.ps1",
      "",
      [
        "Invoke-WebRequest -Uri $uri -TimeoutSec `",
        "  30",
        "$reply = iNvoKe-ReStMeThOd -Headers @{note='-TimeoutSec 40'} `",
        "  -TiMeOuTsEc `",
        "    31 # -TimeoutSec 41",
        "Invoke-WebRequest -Uri (Get-Uri -TimeoutSec 42) -TimeoutSec `",
        "  $configured",
        "Invoke-WebRequest -TimeoutSec `",
        "  0",
        "Invoke-RestMethod -TimeoutSec `",
        "  32#suffix",
        "Invoke-WebRequest -TimeoutSec 33`",
        "$unit",
        "Invoke-RestMethod -TimeoutSec`",
        "34",
      ].join("\n"),
      ["1 fixed -TimeoutSec 30", "4 fixed -TiMeOuTsEc 31"],
      ["3 fixed -TimeoutSec 40", "5 fixed -TimeoutSec 41", "6 fixed -TimeoutSec 42"],
    ],
    [
      "scripts/continued-comparison.ps1",
      [
        "Invoke-WebRequest -TimeoutSec `",
        "  030.00",
        "Invoke-RestMethod -TimeoutSec 15",
        "Invoke-WebRequest -TimeoutSec 17",
        "Invoke-RestMethod -TimeoutSec 18",
      ].join("\r\n"),
      [
        "Invoke-WebRequest -timeoutsec 30",
        "Invoke-RestMethod -TimeoutSec `",
        "  30",
        "Invoke-WebRequest -TimeoutSec `",
        "  17",
        "Invoke-WebRequest -TimeoutSec 017.0",
        "Invoke-WebRequest -TimeoutSec `",
        "  18",
      ].join("\r\n"),
      ["2 fixed -TimeoutSec 30", "6 fixed -TimeoutSec 017.0", "7 fixed -TimeoutSec 18"],
    ],
    [
      "scripts/budgets.ps1",
      [
        "Invoke-WebRequest -TimeoutSec 010.0 -OperationTimeoutSeconds:20",
        "Invoke-RestMethod -OperationTimeoutSeconds 30",
        "Invoke-RestMethod -TimeoutSec 40",
        "Invoke-WebRequest -TimeoutSec 50",
        "Invoke-WebRequest -OperationTimeoutSeconds 60",
      ].join("\r\n"),
      [
        "$r = INVOKE-WEBREQUEST -OperationTimeoutSeconds: 20 -cOnNeCtIoNtImEoUtSeCoNdS:10",
        "Invoke-RestMethod -TimeoutSec:30",
        "Invoke-RestMethod -OperationTimeoutSeconds 40",
        "Invoke-WebRequest -TimeoutSec: 50 `",
        "  -OperationTimeoutSeconds:`",
        "50",
        "Invoke-WebRequest -ConnectionTimeoutSeconds 50",
      ].join("\r\n"),
      [
        "2 fixed -TimeoutSec 30",
        "3 fixed -OperationTimeoutSeconds 40",
        "5 fixed -OperationTimeoutSeconds 50",
        "7 fixed -ConnectionTimeoutSeconds 50",
      ],
    ],
    [
      "scripts/connection.ps1",
      "Write-Output 'sample -tImEoUtSeC:12'",
      "Write-Output 'sample -ConnectionTimeoutSeconds 012.0'; Invoke-WebRequest -ConnectionTimeoutSeconds 12",
      ["1 fixed -ConnectionTimeoutSeconds 12"],
    ],
    [
      "scripts/operation.ps1",
      "",
      "Invoke-RestMethod -OperationTimeoutSeconds: 15",
      ["1 fixed -OperationTimeoutSeconds 15"],
    ],
    [
      "scripts/chains.ps1",
      "",
      [
        "Write-Output ready && Out-Null; if ($go) { Invoke-WebRequest -Uri $uri -OperationTimeoutSeconds 30 }",
        "Write-Output ready || Invoke-RestMethod -ConnectionTimeoutSeconds 31",
        "Write-Output ready && Out-Null || Out-Null; if ($go) { Invoke-WebRequest `",
        "-TimeoutSec 32 }",
      ].join("\n"),
      [
        "1 fixed -OperationTimeoutSeconds 30",
        "2 fixed -ConnectionTimeoutSeconds 31",
        "4 fixed -TimeoutSec 32",
      ],
    ],
    [
      "scripts/splats.ps1",
      [
        "Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile @timeouts",
        "$release = Invoke-RestMethod -Uri $releaseApi -Headers $headers @requestTimeouts",
        "Invoke-WebRequest -TimeoutSec 010.0 -OperationTimeoutSeconds 20",
        "Invoke-RestMethod -OperationTimeoutSeconds 40",
        "Invoke-WebRequest @timeouts -OperationTimeoutSeconds 50",
        "Invoke-RestMethod @requestTimeouts -OperationTimeoutSeconds 42",
      ].join("\r\n"),
      [
        "Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile @timeouts -OperationTimeoutSeconds 30",
        "$release = Invoke-RestMethod -Uri $releaseApi -Headers $headers @requestTimeouts -TimeoutSec 31",
        "Write-Output ready || Out-Null; if ($go) { INVOKE-WEBREQUEST @timeouts -OperationTimeoutSeconds:20 -cOnNeCtIoNtImEoUtSeCoNdS:10 }",
        "Invoke-WebRequest @timeouts -OperationTimeoutSeconds 40",
        "Invoke-WebRequest @timeouts -OperationTimeoutSeconds 50; Invoke-WebRequest @timeouts `",
        "-OperationTimeoutSeconds:050.0",
        "Invoke-RestMethod @requestTimeouts -OperationTimeoutSeconds 41",
      ].join("\r\n"),
      [
        "1 fixed -OperationTimeoutSeconds 30",
        "2 fixed -TimeoutSec 31",
        "4 fixed -OperationTimeoutSeconds 40",
        "6 fixed -OperationTimeoutSeconds 050.0",
        "7 fixed -OperationTimeoutSeconds 41",
      ],
    ],
    [
      "scripts/splat-data.ps1",
      "",
      [
        "$timeouts = @{ OperationTimeoutSeconds = 60 }; Invoke-WebRequest @timeouts",
        "$array = @(Invoke-WebRequest @timeouts -TimeoutSec 61)",
        "$sample = { Invoke-WebRequest @timeouts -TimeoutSec 62 }",
        "data { Invoke-WebRequest @timeouts -TimeoutSec 63 }",
        "& $command @timeouts -TimeoutSec 64",
        "Invoke-WebRequest --% @timeouts -TimeoutSec 65; Invoke-RestMethod -TimeoutSec 66",
        "Write-Output 'Example: Invoke-WebRequest @timeouts -TimeoutSec 67' # -TimeoutSec 68",
        "$help = @'",
        "Write-Output ready && Invoke-RestMethod @timeouts -TimeoutSec 69",
        "'@",
      ].join("\n"),
      ["2 fixed -TimeoutSec 61"],
      [
        "3 fixed -TimeoutSec 62",
        "4 fixed -TimeoutSec 63",
        "5 fixed -TimeoutSec 64",
        "6 fixed -TimeoutSec 65",
        "6 fixed -TimeoutSec 66",
        "7 fixed -TimeoutSec 67",
        "7 fixed -TimeoutSec 68",
        "9 fixed -TimeoutSec 69",
      ],
    ],
    [
      "scripts/subexpressions.ps1",
      "",
      [
        "$page = $(Invoke-WebRequest -TimeoutSec 70)",
        "Write-Output (Invoke-RestMethod @args -OperationTimeoutSeconds 71)",
        "$pages = @(",
        "  Invoke-RestMethod -TimeoutSec 72; Invoke-WebRequest -TimeoutSec 73",
        ")",
        "Invoke-WebRequest -Body (Invoke-RestMethod -TimeoutSec 74) -TimeoutSec 75",
        "Write-Output @('Invoke-WebRequest -TimeoutSec 76'; Write-Output -TimeoutSec 77)",
        "$sample = { $(Invoke-RestMethod -TimeoutSec 78) }",
        "$data = @{ example = '$(Invoke-WebRequest -TimeoutSec 79)' }",
        "# @(Invoke-RestMethod -TimeoutSec 80)",
        'Write-Output "download: $(Invoke-RestMethod -TimeoutSec 81)"',
        'Write-Output "`$(Invoke-RestMethod -TimeoutSec 82)"',
        "Write-Output `(Invoke-WebRequest -TimeoutSec 83 `)",
      ].join("\r\n"),
      [
        "1 fixed -TimeoutSec 70",
        "2 fixed -OperationTimeoutSeconds 71",
        "4 fixed -TimeoutSec 72",
        "4 fixed -TimeoutSec 73",
        "6 fixed -TimeoutSec 74",
        "6 fixed -TimeoutSec 75",
        "11 fixed -TimeoutSec 81",
      ],
      [
        "7 fixed -TimeoutSec 76",
        "7 fixed -TimeoutSec 77",
        "8 fixed -TimeoutSec 78",
        "9 fixed -TimeoutSec 79",
        "10 fixed -TimeoutSec 80",
        "12 fixed -TimeoutSec 82",
        "13 fixed -TimeoutSec 83",
      ],
    ],
    [
      "scripts/request-targets.ps1",
      [
        'Invoke-RestMethod -Uri "https://example.test/index.json" @requestTimeouts -OperationTimeoutSeconds 30 -TimeoutSec 12',
        "$release = Invoke-RestMethod -Uri $releaseApi -Headers $headers @requestTimeouts",
        "Invoke-WebRequest -TimeoutSec 31 -UseBasicParsing -Uri $Uri -OutFile $OutFile @timeouts",
        "Invoke-WebRequest -Uri $mirror -TimeoutSec 31",
      ].join("\r\n"),
      [
        'Invoke-RestMethod -OperationTimeoutSeconds $configured -Uri "https://example.test/index.json" -TimeoutSec 12',
        "$release = Invoke-RestMethod -OperationTimeoutSeconds 30 -Headers $headers @requestTimeouts -Uri $releaseApi",
        "Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile @timeouts -TimeoutSec $configured",
        "Invoke-WebRequest -Uri $MIRROR -TimeoutSec 31; Invoke-WebRequest -TimeoutSec 31 -Uri $mirror",
      ].join("\r\n"),
      ["2 fixed -OperationTimeoutSeconds 30", "4 fixed -TimeoutSec 31"],
    ],
    [
      "scripts/literal-targets.ps1",
      [
        "Invoke-WebRequest -Uri 'https://example.test/A' -TimeoutSec 32 -OperationTimeoutSeconds 18",
        'Invoke-WebRequest -OperationTimeoutSeconds 33 -Uri "https://example.test/a"',
        "Invoke-RestMethod -TimeoutSec 34 -Uri '$index'",
      ].join("\r\n"),
      [
        "Invoke-WebRequest -OperationTimeoutSeconds 18 -Uri https://example.test/A -TimeoutSec $configured",
        'Invoke-WebRequest -Uri:"https://example.test/a" -TimeoutSec 32 -OperationTimeoutSeconds 33',
        "Invoke-RestMethod -Uri $index -TimeoutSec 34",
      ].join("\r\n"),
      ["2 fixed -TimeoutSec 32", "3 fixed -TimeoutSec 34"],
    ],
    [
      "scripts/positional-targets.ps1",
      [
        "Invoke-RestMethod -Uri $releaseApi -TimeoutSec 30",
        "Invoke-WebRequest 'https://example.test/A' -OperationTimeoutSeconds 31",
        "Invoke-RestMethod -OperationTimeoutSeconds:32 $oldApi",
        "Invoke-WebRequest https://example.test/start -TimeoutSec 33",
        "Invoke-WebRequest -Uri $uri -TimeoutSec 34",
      ].join("\n"),
      [
        "$r = INVOKE-RESTMETHOD -ConnectionTimeoutSeconds:030 `",
        '  "$RELEASEAPI"',
        'Invoke-WebRequest -OperationTimeoutSeconds 31 -Uri "https://example.test/A"',
        "Invoke-RestMethod -OperationTimeoutSeconds:032 $nextApi",
        "Invoke-WebRequest https://example.test/next -TimeoutSec:033",
        "Invoke-WebRequest -UseBasicParsing $URI -TimeoutSec 34",
      ].join("\r\n"),
      ["4 fixed -OperationTimeoutSeconds 032", "5 fixed -TimeoutSec 033"],
    ],
    [
      "scripts/quoted-web-options.ps1",
      [
        "Invoke-RestMethod -Uri $uri -OperationTimeoutSeconds $budget -TimeoutSec 17",
        "Invoke-WebRequest -Uri $uri -ConnectionTimeoutSeconds '018'",
        "Write-Output '-TimeoutSec \"32\"' \"-OperationTimeoutSeconds '30'\" \"-TimeoutSec '31'\"",
      ].join("\n"),
      [
        'Invoke-RestMethod -Uri $uri -ConnectionTimeoutSeconds:"017" `',
        "  -oPeRaTiOnTiMeOuTsEcOnDs:`",
        "  '030'",
        "Invoke-WebRequest -TimeoutSec:18 -Uri $uri",
        'Invoke-WebRequest -Uri $uri -tImEoUtSeC:"031"',
        "Invoke-RestMethod $uri -OperationTimeoutSeconds '0' -TimeoutSec \"2147483648\"",
        'Invoke-RestMethod $uri -TimeoutSec "$budget" -OperationTimeoutSeconds $budget',
        "Invoke-WebRequest $uri -Headers @{ note = '-TimeoutSec \"32\"' } -Body \"-OperationTimeoutSeconds '30'\" # -TimeoutSec '31'",
      ].join("\r\n"),
      ["2 fixed -oPeRaTiOnTiMeOuTsEcOnDs '030'", '5 fixed -tImEoUtSeC "031"'],
    ],
    [
      "scripts/common-option-targets.ps1",
      [
        "Invoke-WebRequest $uri -TimeoutSec 30",
        "Invoke-WebRequest -ErrorAction Stop $uri -TimeoutSec 31",
        "Invoke-RestMethod -Uri $uri -OperationTimeoutSeconds 32",
        "Invoke-RestMethod -WarningAction Continue $uri -OperationTimeoutSeconds 33",
        "Invoke-WebRequest -UnknownOption $first -TimeoutSec 34",
        "Invoke-RestMethod @options $first -TimeoutSec 35",
      ].join("\n"),
      [
        "Invoke-WebRequest -Verbose -ErrorAction Stop $URI -ConnectionTimeoutSeconds:030",
        "Invoke-WebRequest -ErrorAction Stop $mirror -TimeoutSec 31",
        "Invoke-RestMethod -OperationTimeoutSeconds 32 -WarningAction Continue $URI",
        "Invoke-RestMethod -WarningAction Continue $mirror -OperationTimeoutSeconds 33",
        "Invoke-WebRequest -UnknownOption $mirror -TimeoutSec 34",
        "Invoke-RestMethod @options $mirror -TimeoutSec 35",
      ].join("\n"),
      ["2 fixed -TimeoutSec 31", "4 fixed -OperationTimeoutSeconds 33"],
    ],
    [
      "scripts/positional-controls.ps1",
      [
        "Invoke-RestMethod -Headers $first @request -TimeoutSec 35",
        "Invoke-WebRequest @options -OperationTimeoutSeconds 36",
        "Invoke-WebRequest -OutFile $artifact -TimeoutSec 37",
        "Invoke-RestMethod @sources -TimeoutSec 38",
        "Invoke-RestMethod -TimeoutSec 39",
      ].join("\n"),
      [
        "Invoke-RestMethod -Headers $second @request -TimeoutSec 35",
        "Invoke-WebRequest @other -OperationTimeoutSeconds 36",
        "Invoke-WebRequest $artifact -TimeoutSec 37",
        "Invoke-RestMethod $sources -TimeoutSec 38",
        "Invoke-RestMethod -ConnectionTimeoutSeconds:039",
        "irm $releaseApi -TimeoutSec 40; iwr $uri -OperationTimeoutSeconds 41",
      ].join("\n"),
      ["3 fixed -TimeoutSec 37", "4 fixed -TimeoutSec 38"],
      ["6 fixed -TimeoutSec 40", "6 fixed -OperationTimeoutSeconds 41"],
    ],
    ...(["\n", "\r\n"] as const).map(
      (eol) =>
        [
          `scripts/hashtable-values-${eol === "\n" ? "lf" : "crlf"}.ps1`,
          "",
          [
            "$result = @{ Releases = @(Invoke-RestMethod -Uri $releaseApi -OperationTimeoutSeconds 50) }",
            "$r = Invoke-WebRequest $uri -Headers @{",
            "  Accept = $(Invoke-RestMethod $types -TimeoutSec:051)",
            "  Trace = (Invoke-WebRequest $probe -TimeoutSec 52)",
            "  Nested = @(@{ Sample = 'Invoke-RestMethod -TimeoutSec 53'; Active = $(Invoke-RestMethod $other -TimeoutSec 54) })",
            "  Deferred = @({ Invoke-WebRequest $later -TimeoutSec 55 })",
            '  Example = "Example: @(Invoke-WebRequest -TimeoutSec 56)"',
            "} -ConnectionTimeoutSeconds:057",
            "$opts = @{ OperationTimeoutSeconds = 58; Label = 'Invoke-WebRequest -TimeoutSec 59' }; Invoke-WebRequest @opts",
          ].join(eol),
          [
            "1 fixed -OperationTimeoutSeconds 50",
            "3 fixed -TimeoutSec 051",
            "4 fixed -TimeoutSec 52",
            "5 fixed -TimeoutSec 54",
            "8 fixed -ConnectionTimeoutSeconds 057",
          ],
          [
            "5 fixed -TimeoutSec 53",
            "6 fixed -TimeoutSec 55",
            "7 fixed -TimeoutSec 56",
            "9 fixed -TimeoutSec 59",
          ],
        ] as const,
    ),
    [
      "scripts/bound-seconds.ps1",
      [
        "Invoke-RestMethod -OperationTimeoutSeconds 30 -ConnectionTimeoutSeconds 22",
        "Invoke-WebRequest -OperationTimeoutSeconds 21.5 -TimeoutSec 1.5",
        "Invoke-WebRequest -TimeoutSec 2147483647",
      ].join("\n"),
      [
        "Invoke-RestMethod -OperationTimeoutSeconds 30.1 -TimeoutSec 22.5",
        "Invoke-WebRequest -OperationTimeoutSeconds 22 -TimeoutSec 2.49",
        "Invoke-WebRequest -TimeoutSec 2147483647.4",
        "Invoke-RestMethod -OperationTimeoutSeconds 0.5 -ConnectionTimeoutSeconds 0.49",
        "Invoke-WebRequest -OperationTimeoutSeconds 2147483647.5 -TimeoutSec 2147483648",
        "Invoke-WebRequest -TimeoutSec -2 -OperationTimeoutSeconds 3.4s",
        "Invoke-WebRequest -tImEoUtSeC:000.51 -OperationTimeoutSeconds 30.6",
      ].join("\n"),
      ["7 fixed -tImEoUtSeC 000.51", "7 fixed -OperationTimeoutSeconds 30.6"],
    ],
    [
      "scripts/guarded.ps1",
      "",
      [
        "if ($go) { Invoke-WebRequest -Uri $uri -TimeoutSec:30; $r = Invoke-RestMethod -oPeRaTiOnTiMeOuTsEcOnDs: 31 }",
        "Invoke-RestMethod -ConnectionTimeoutSeconds 32 -OperationTimeoutSeconds:33",
        "Invoke-WebRequest -OperationTimeoutSeconds:34 -TimeoutSec 35",
        "Write-Output 'sample; Invoke-WebRequest -OperationTimeoutSeconds:36'",
        "# Invoke-WebRequest -ConnectionTimeoutSeconds: 37",
        "$sample = { Invoke-WebRequest -TimeoutSec:38 }; Invoke-WebRequest -TimeoutSec:39",
        "Write-Output hi`; Invoke-RestMethod -OperationTimeoutSeconds:40",
        "Invoke-WebRequest --% -TimeoutSec:41; Invoke-RestMethod -TimeoutSec:42",
        "Invoke-RestMethod -OperationTimeoutSeconds:$budget -ConnectionTimeoutSeconds:0",
        "Invoke-WebRequest -Headers @{ note = '-OperationTimeoutSeconds:43' } -TimeoutSec:44",
      ].join("\n"),
      [
        "1 fixed -TimeoutSec 30",
        "1 fixed -oPeRaTiOnTiMeOuTsEcOnDs 31",
        "2 fixed -ConnectionTimeoutSeconds 32",
        "2 fixed -OperationTimeoutSeconds 33",
        "3 fixed -OperationTimeoutSeconds 34",
        "3 fixed -TimeoutSec 35",
        "6 fixed -TimeoutSec 39",
        "10 fixed -TimeoutSec 44",
      ],
      [
        "4 fixed -OperationTimeoutSeconds 36",
        "5 fixed -ConnectionTimeoutSeconds 37",
        "6 fixed -TimeoutSec 38",
        "7 fixed -OperationTimeoutSeconds 40",
        "8 fixed -TimeoutSec 41",
        "8 fixed -TimeoutSec 42",
        "10 fixed -OperationTimeoutSeconds 43",
      ],
    ],
    [
      "scripts/install.ps1",
      "",
      [
        "if ($Help) {",
        '    @"',
        "  Example: Invoke-WebRequest -TimeoutSec 31",
        '"@ | Write-Output',
        "    return",
        "}",
        "Write-Verbose 'Example: -TimeoutSec 30'",
        'Write-Host "Sample: -TimeoutSec 32" # -TimeoutSec 33',
        "Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile -TimeoutSec 34",
        "# Example: -TimeoutSec 35",
        '    $index = iNvoKe-ReSTMethod -Uri "https://example.test/index" -tImeOuTSEc 36',
        "    invoke-webrequest -TIMEOUTSEC 37",
        "Invoke-RestMethod -Uri $Uri -TimeoutSec $configured",
        "Invoke-WebRequest -Body 'sample -TimeoutSec 38' -TimeoutSec 39 # -TimeoutSec 40",
        "Write-Output Invoke-RestMethod -TimeoutSec 41",
        "$constructed = 'Invoke-RestMethod'; & $constructed -TimeoutSec 42",
        '$description = "Invoke-WebRequest -TimeoutSec 43"',
        "$usage = @'",
        "Invoke-RestMethod -TimeoutSec 44",
        "'@",
        "<#",
        "Invoke-WebRequest -TimeoutSec 45",
        "#>",
        "$call = {",
        "  Invoke-RestMethod -TimeoutSec 46",
        "}",
        "Invoke-RestMethod --% -TimeoutSec 47",
        "Invoke-WebRequest @requestTimeouts",
        "function Save-InstallerDownload {",
        "  if ($download) {",
        "    Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile -TimeoutSec 48",
        "  }",
        "}",
      ].join("\n"),
      [
        "9 fixed -TimeoutSec 34",
        "11 fixed -tImeOuTSEc 36",
        "12 fixed -TIMEOUTSEC 37",
        "14 fixed -TimeoutSec 39",
        "31 fixed -TimeoutSec 48",
      ],
      [
        "3 fixed -TimeoutSec 31",
        "7 fixed -TimeoutSec 30",
        "8 fixed -TimeoutSec 32",
        "8 fixed -TimeoutSec 33",
        "10 fixed -TimeoutSec 35",
        "14 fixed -TimeoutSec 38",
        "14 fixed -TimeoutSec 40",
        "15 fixed -TimeoutSec 41",
        "16 fixed -TimeoutSec 42",
        "17 fixed -TimeoutSec 43",
        "19 fixed -TimeoutSec 44",
        "22 fixed -TimeoutSec 45",
        "25 fixed -TimeoutSec 46",
        "27 fixed -TimeoutSec 47",
      ],
    ],
  ] as const;
  for (const [file, before] of cases) {
    if (before) {
      write(file, before);
    }
  }
  git("add", ".");
  git("commit", "-m", "base");
  for (const [file, , after] of cases) {
    write(file, after);
  }
  git("add", ".");
  git("commit", "-m", "head");
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(
    root,
    ["--base", "HEAD^", "--no-merge-base", "--staged"],
    (hit) => warnings.push(hit),
  );
  for (const row of cases) {
    const file = row[0];
    const blocks = row[3] ?? [];
    const advice = row[4] ?? [];
    const forFile = (hits: string[]) => hits.filter((hit) => hit.startsWith(file + ":"));
    expect.soft(forFile(findings), file).toEqual(blocks.map((hit) => file + ":" + hit));
    expect.soft(forFile(warnings), file).toEqual(advice.map((hit) => file + ":" + hit));
  }
});

it("only blocks native timeout operands in code, not examples beside them", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    ["apps/ios/Detail.swift", 'let detail = "Expected withTimeout(5000)"', []],
    [
      "apps/ios/Client.swift",
      'let detail = #"Expected "withTimeout(51)""#; var request = URLRequest(url: url); request.timeoutInterval = 52; // withTimeout(53)',
      ["1 fixed timeoutInterval = 52"],
    ],
    [
      "apps/android/Client.kt",
      'val detail = """Expected "withTimeout(61)" """; /* outer /* inner */ withTimeout(62) */ kotlinx.coroutines.withTimeout(63) { fetch() }',
      ["1 fixed withTimeout(63"],
    ],
    [
      "apps/android/Interpolation.kt",
      'val detail = "Expected ${show("withTimeout(64)")}"; kotlinx.coroutines.withTimeout(65) { fetch() }',
      ["1 fixed withTimeout(65"],
    ],
    [
      "scripts/client.py",
      'from urllib.request import urlopen as request; detail = """Example:\nrequest(timeout=71) and "withTimeout(72)"\n"""; request(timeout=73) # withTimeout(74)',
      ["3 fixed timeout=73"],
    ],
    [
      "crates/example/src/client.rs",
      'let detail = r##"Expected "client.timeout(Duration::from_secs(81))""##; /* timeout(82) */ tokio::time::timeout(Duration::from_secs(83), work);',
      ["1 fixed timeout(Duration::from_secs(83"],
    ],
    [
      "scripts/client.sh",
      'printf "%s" "curl --max-time=91"; curl "--max-time=92" example.test',
      ["1 fixed --max-time=92"],
    ],
  ] as const;
  for (const [file, source] of cases) {
    write(file, source);
  }
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"]);
  for (const [file, , expected] of cases) {
    expect
      .soft(
        findings.filter((message) => message.startsWith(file + ":")),
        file,
      )
      .toEqual(expected.map((hit) => file + ":" + hit));
  }
});

it("requires a known deadline owner for native member assignments", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    [
      "scripts/Telemetry.swift",
      [
        ["sample.timeoutInterval = 52", false],
        ["var request = DiagnosticSample(); request.timeoutInterval = 53", false],
        [
          "let settings: DiagnosticSample = load(); settings.timeoutIntervalForResource = 54",
          false,
        ],
        ["var packet = URLRequest(url: url); packet.timeoutInterval = 55", true],
        [
          "let limits: URLSessionConfiguration = load(); limits.timeoutIntervalForRequest = 56",
          true,
        ],
        [
          "let policy = URLSessionConfiguration.ephemeral; policy.timeoutIntervalForResource = 57",
          true,
        ],
        ["var outgoing: URLRequest = makeRequest(); outgoing.timeoutInterval = 58", true],
        ['outgoing.setValue("application/json", forHTTPHeaderField: "Accept")', null],
        ["var tag = makeTag(); tag = nextTag(); audit.record(tag)", null],
        [
          "outgoing.timeoutInterval = 86; sample.timeoutInterval = 87",
          [
            ["timeoutInterval = 86", true],
            ["timeoutInterval = 87", false],
          ],
        ],
        ["let result = replace(&outgoing); outgoing.timeoutInterval = 88", false],
        ['let note = "var marker = URLRequest(url: url)"; marker.timeoutInterval = 59', false],
        ["func prepare() { var local = URLRequest(url: url) }", null],
        ["func display(local: DiagnosticSample) { local.timeoutInterval = 60 }", false],
        ["var candidate = URLRequest(url: url)", null],
        ["do { let candidate = DiagnosticSample(); candidate.timeoutInterval = 61 }", false],
        ["var rebound: Any = URLRequest(url: url); rebound = DiagnosticSample()", null],
        ["(rebound as! DiagnosticSample).timeoutInterval = 62", false],
        ["var replaceable = URLRequest(url: url); replaceable = replacement", null],
        ["replaceable.timeoutInterval = 65", false],
        [
          "let connection = URLSessionConfiguration.default; record.connection.timeoutIntervalForRequest = 63",
          false,
        ],
        ["let snapshot = URLRequest(url: url).diagnostics(); snapshot.timeoutInterval = 64", false],
        ["let defaults = URLRequest.default; defaults.timeoutInterval = 67", false],
      ],
    ],
    [
      "scripts/LocalRequest.swift",
      [
        ["struct URLRequest { var timeoutInterval = 0 }", null],
        ["var local = URLRequest(); local.timeoutInterval = 66", false],
      ],
    ],
    [
      "scripts/telemetry.kt",
      [
        ["import java.net.URLConnection", null],
        ["import javax.net.ssl.HttpsURLConnection as SecureConnection", null],
        ["val connection = Telemetry(); connection.readTimeout = 71", false],
        ["kotlinx.coroutines.withTimeout(72) { fetch() }", true],
        [
          "val wireForSetter: java.net.URLConnection = open(); wireForSetter.setReadTimeout(101)",
          true,
        ],
        ["metric.setReadTimeout(102)", false],
        ["val wire: java.net.HttpURLConnection = open()", null],
        ['wire.setRequestProperty("Accept", "application/json")', null],
        ["wire.connectTimeout = 5_000", true],
        ["wire.writeTimeout = 5_001", false],
        ["var stream: URLConnection = open(); stream.readTimeout = 73", true],
        ["record(wire.url); stream = replacement; audit.record(url = stream.url)", null],
        [
          "wire.readTimeout = 5_002; stream.readTimeout = 89",
          [
            ["readTimeout = 5_002", true],
            ["readTimeout = 89", false],
          ],
        ],
        ["val secure: SecureConnection = open(); secure.connectTimeout = 74", true],
        [
          "val conn = url.openConnection() as java.net.HttpURLConnection; conn.connectTimeout = 5_000",
          true,
        ],
        ["var channel = value as URLConnection; channel.readTimeout = 90", true],
        ["channel = replacement; channel.readTimeout = 91", false],
        ["val encrypted = open() as SecureConnection; encrypted.connectTimeout = 92", true],
        [
          "val maybe = value as? URLConnection; requireNotNull(maybe); maybe.readTimeout = 93",
          false,
        ],
        [
          "val chosen = if (ready) sample() else value as URLConnection; chosen.readTimeout = 94",
          false,
        ],
        ["val backup = cached ?: value as URLConnection; backup.readTimeout = 95", false],
        ["val sum = sample + value as URLConnection; sum.readTimeout = 96", false],
        ["val nested = describe(value as URLConnection); nested.readTimeout = 97", false],
        ["val detail = (value as URLConnection).describe(); detail.readTimeout = 98", false],
        ["val metric = value as diagnostic.HttpURLConnection; metric.readTimeout = 99", false],
        [
          'val tls: javax.net.ssl.HttpsURLConnection = open(); val note = "tls.readTimeout = 75;"; tls.readTimeout = 76',
          [
            ["readTimeout = 75", false],
            ["readTimeout = 76", true],
          ],
        ],
        ["val client: diagnostic.HttpURLConnection = sample(); client.readTimeout = 77", false],
        ["val log: java.net.HttpsURLConnection = sample(); log.connectTimeout = 78", false],
        ["val unknown: HttpURLConnection = sample(); unknown.readTimeout = 79", false],
        ["val outer: URLConnection = open()", null],
        ["run { val outer = Telemetry(); outer.readTimeout = 80 }", false],
      ],
    ],
    [
      "scripts/local.kt",
      [
        ["import java.net.HttpURLConnection", null],
        ["import diagnostic.HttpsURLConnection", null],
        ["class HttpURLConnection { var readTimeout = 0 }", null],
        ["val local: HttpURLConnection = sample(); local.readTimeout = 81", false],
        ["val shadow = value as HttpURLConnection; shadow.readTimeout = 100", false],
        ["val fake: HttpsURLConnection = sample(); fake.connectTimeout = 82", false],
        ["val real: java.net.HttpURLConnection = open(); real.readTimeout = 83", true],
        [
          'val note = "val marker: java.net.URLConnection = open()"; marker.readTimeout = 84',
          false,
        ],
      ],
    ],
    [
      "scripts/generic.kt",
      [
        ["import java.net.URLConnection", null],
        ["fun <URLConnection : Diagnostic> record(sample: URLConnection) {", null],
        ["val link: URLConnection = sample; link.readTimeout = 85", false],
        ["}", null],
      ],
    ],
    [
      "scripts/telemetry.py",
      [
        ["import requests; request = Diagnostic(); request.timeout = 81", false],
        ["requests.get(url, timeout=82)", true],
      ],
    ],
    [
      "crates/example/src/telemetry.rs",
      [
        ["let mut client = Diagnostic::default(); client.read_timeout = 91;", false],
        ["tokio::time::timeout(Duration::from_secs(92), work);", true],
      ],
    ],
  ] as const;
  for (const [file, rows] of cases) {
    write(file, rows.map(([source]) => source).join("\n"));
  }
  const advisory: string[] = [];
  const blocking = await findNewFixedTimeouts(root, ["--base", "HEAD"], (hit) =>
    advisory.push(hit),
  );
  for (const [file, rows] of cases) {
    for (const [i, [source, blocks]] of rows.entries()) {
      if (blocks === null) {
        continue;
      }
      const expected = typeof blocks === "boolean" ? [["", blocks] as const] : blocks;
      for (const [key, deadline] of expected) {
        const prefix = file + ":" + (i + 1) + " fixed " + key;
        expect
          .soft(
            blocking.some((hit) => hit.startsWith(prefix)),
            source,
          )
          .toBe(deadline);
        expect
          .soft(
            advisory.some((hit) => hit.startsWith(prefix)),
            source,
          )
          .toBe(!deadline);
      }
    }
  }
});

it("distinguishes defaults and diagnostic data from deadlines that reach a request", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const axiosImport = 'import axios from "axios";';
  const httpImport = 'import http, {request} from "node:http";';
  const processImport = 'import childProcess, {spawn,exec,execFile} from "node:child_process";';
  const rust = "let mut opts = RequestOptions { timeout: 39 }; ";
  const browserWait = (body: string) =>
    'import type { Page as Tab, Locator } from "playwright-core"; function run(page: Tab, locator: Locator) {' +
    body +
    "}";
  const abortTimers = (name: string, body: string) =>
    [
      ["ts", name, body, false],
      ["ts", name + "-connected", body + "; fetch(url, {signal: gate.signal});", true],
    ] as const;
  const cases = [
    [
      "ts",
      "fallback-finally",
      'import net from "node:net";function open(active){const s=net.connect(443);const stop=()=>s.destroy();if(active){s.setTimeout(5000,stop);return s;}try{run()}finally{s.off("timeout",stop);}}',
      true,
    ],
    [
      "ts",
      "return-cleanup",
      'import net from "node:net";function open(){const s=net.connect(443);const stop=()=>s.destroy();try{s.setTimeout(5000,stop);return s;}finally{s.off("timeout",stop);}}',
      false,
    ],
    [
      "ts",
      "return-notify",
      'import net from "node:net";function open(active){const socket=net.connect(443);const stop=()=>socket.destroy();if(active){socket.setTimeout(5000,logIdle);return socket;}socket.on("timeout",stop);}',
      false,
    ],
    [
      "ts",
      "return-enforce",
      'import net from "node:net";function open(active){const socket=net.connect(443);const stop=()=>socket.destroy();if(active){socket.setTimeout(5000,stop);return socket;}socket.off("timeout",stop);}',
      true,
    ],
    [
      "ts",
      "module-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();if(active){s.setTimeout(5000,stop);}s.off("timeout",stop);await read()',
      false,
    ],
    [
      "ts",
      "outer-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();async function setup(){if(active){s.setTimeout(5000,stop);}s.off("timeout",stop);await read()}',
      false,
    ],
    [
      "ts",
      "server-removed",
      'import http from "node:http";const srv=http.createServer();srv.on("timeout",logIdle);srv.off("timeout",logIdle);srv.setTimeout(5000);srv.listen(port);',
      true,
    ],
    [
      "ts",
      "server-named-removed",
      'import http from "node:http";const srv=http.createServer();const logIdle=()=>log();srv.on("timeout",logIdle);srv.off("timeout",logIdle);srv.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "exclusive-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();if(active){s.setTimeout(5000,stop);}else{s.off("timeout",stop);}await read();',
      true,
    ],
    [
      "ts",
      "late-server-listener",
      'import http from "node:http";const srv=http.createServer();srv.setTimeout(5000);await config();srv.on("timeout",logIdle);srv.listen(port);',
      false,
    ],
    [
      "ts",
      "external-server-listener",
      'import http from "node:http";const srv=http.createServer();srv.on("timeout",logIdle);function start(){srv.setTimeout(5000);srv.listen(port);}',
      false,
    ],
    [
      "ts",
      "sync-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();try{s.setTimeout(5000,stop);}finally{s.off("timeout",stop);}await read()',
      false,
    ],
    [
      "ts",
      "before-yield",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.setTimeout(5000,stop);s.off("timeout",stop);await read()',
      false,
    ],
    [
      "ts",
      "after-yield",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.setTimeout(5000,stop);await read();s.off("timeout",stop);',
      true,
    ],
    [
      "ts",
      "shutdown-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);s.setTimeout(5000);try{await once(s,"close");}finally{s.off("timeout",stop);}',
      true,
    ],
    [
      "ts",
      "early-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);try{await handshake()}finally{s.off("timeout",stop);}s.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "deferred-close",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);s.once("close",()=>s.off("timeout",stop));s.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "deferred-closure",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);function cleanup(){s.off("timeout",stop)}s.once("close",cleanup);s.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "listener-prior-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);try{handshake()}finally{s.off("timeout",stop)}s.setTimeout(5000,logIdle);',
      false,
    ],
    [
      "ts",
      "listener-late-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);s.setTimeout(5000);s.once("close",()=>s.off("timeout",stop));',
      true,
    ],
    [
      "ts",
      "listener-other-cleanup",
      'import net from "node:net";const s=net.connect(443);const stop=()=>s.destroy();s.on("timeout",stop);try{handshake()}finally{s.off("timeout",log)}s.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "listener-close",
      'import net from "node:net";const socket=net.connect(443);const stop=()=>socket.destroy();socket.setTimeout(5000,stop);socket.once("close",()=>socket.off("timeout",stop));',
      true,
    ],
    [
      "ts",
      "listener-duplicates",
      'import net from "node:net";const socket=net.connect(443);const stop=()=>socket.destroy();socket.on("timeout",stop);socket.setTimeout(5000,stop);socket.off("timeout",stop);',
      true,
    ],
    [
      "ts",
      "listener-alias",
      'import net from "node:net";const socket=net.connect(443);const stop=()=>socket.destroy();const handler=stop;socket.on("timeout",stop);socket.off("timeout",handler);socket.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "listener-alias-register",
      'import net from "node:net";const socket=net.connect(443);const stop=()=>socket.destroy();const handler=stop;socket.on("timeout",handler);socket.setTimeout(5000);',
      true,
    ],
    ...(
      [
        ["log-then-stop", "if (verbose) log.warn('idle'); req.destroy();", true],
        ["log-only", "if (verbose) log.warn('idle');", false],
        ["conditional-stop", "if (verbose) req.destroy();", false],
        ["other-request", "if (verbose) log.warn('idle'); other.destroy();", false],
        ["prior-stop", "req.destroy(); if (verbose) return;", true],
        ["early-return", "if (verbose) return; req.destroy();", false],
        ["early-throw", "if (verbose) log.warn('idle'); else throw error; req.destroy();", false],
        ["early-await", "if (verbose) await ready(); req.destroy();", false],
        ["late-stop", "await ready(); req.destroy();", false],
        ["loop", "if (verbose) { for (;;) log.warn('idle'); } req.destroy();", false],
        [
          "deferred-stop",
          "if (verbose) log.warn('idle'); queueMicrotask(() => req.destroy());",
          false,
        ],
        [
          "local-return",
          "if (verbose) { queueMicrotask(() => { return; }); } req.destroy();",
          true,
        ],
      ] as const
    ).map(
      ([name, body, blocks]) =>
        [
          "ts",
          `http-timeout-handler-${name}`,
          httpImport +
            `const req = request(url), other = request(url); req.setTimeout(5000, async () => { ${body} });`,
          blocks,
        ] as const,
    ),
    [
      "ts",
      "http-rearm",
      "import http from 'node:http';const req=http.request(url);req.setTimeout(0,()=>req.destroy());req.setTimeout(5000);",
      true,
    ],
    [
      "ts",
      "server-rearm",
      'import http from "node:http";const srv=http.createServer();srv.setTimeout(0,socket=>socket.destroy());srv.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "optional-logger",
      'import net from \'node:net\';const s=net.connect(443);if(debug)s.on("timeout",log);s.on("timeout",()=>s.destroy());s.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "separate-removal",
      'import net from \'node:net\';const s=net.connect(443);s.on("timeout",()=>s.destroy());s.off("timeout",log);s.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "separate-arms",
      'import net from "node:net";const socket=net.connect(443); const stop=()=>socket.destroy(); if (observeOnly) socket.setTimeout(5000,logIdle);else socket.setTimeout(configured,stop);',
      false,
    ],
    [
      "ts",
      "disabled-listener",
      'import net from "node:net";const socket=net.connect(443); const stop=()=>socket.destroy(); socket.setTimeout(configured,stop);socket.setTimeout(0,stop);socket.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "removed-listener",
      'import net from "node:net";const socket=net.connect(443); const stop=()=>socket.destroy(); socket.on("timeout",stop);socket.off("timeout",stop);socket.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "direct-listener",
      'import net from "node:net";const socket=net.connect(443); const stop=()=>socket.destroy(); if(active)socket.setTimeout(5000,stop);',
      true,
    ],
    [
      "ts",
      "ignored-arm",
      'import net from "node:net";const socket=net.connect(443); const stop=()=>socket.destroy(); if(enabled)socket.on("timeout",stop);socket.setTimeout(5000,logIdle);',
      false,
    ],
    [
      "ts",
      "server-reconfigure",
      'import http from "node:http";const srv=http.createServer(); srv.setTimeout(configured,logIdle);srv.setTimeout(5000);srv.listen(port);',
      false,
    ],
    [
      "ts",
      "server-reuse",
      'import http from "node:http";const srv=http.createServer(); srv.setTimeout(configured,socket=>socket.destroy());srv.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "deferred-timeout",
      'import net from "node:net";const s=net.connect(443); function run(){const {promise, reject}=Promise.withResolvers();s.setTimeout(5000,()=>reject(Error()));return promise;}',
      true,
    ],
    [
      "ts",
      "renamed-timeout",
      'import net from "node:net";const s=net.connect(443); function run(){const {promise, reject: fail}=Promise.withResolvers();s.setTimeout(5000,fail);return promise;}',
      true,
    ],
    [
      "ts",
      "fake-deferred",
      'import net from "node:net";const s=net.connect(443); const {reject}=logger;s.setTimeout(5000,reject);',
      false,
    ],
    [
      "ts",
      "server-default",
      'import http from "node:http";const srv=http.createServer(); srv.setTimeout(5000);srv.listen(port)',
      true,
    ],
    [
      "ts",
      "server-destroy",
      'import http from "node:http";const srv=http.createServer(); srv.setTimeout(5000, socket=>socket.destroy());',
      true,
    ],
    [
      "ts",
      "server-notify",
      'import http from "node:http";const srv=http.createServer(); srv.setTimeout(5000, () => log("idle"));',
      false,
    ],
    [
      "ts",
      "server-listener",
      'import http from "node:http";const srv=http.createServer(); srv.on("timeout",log);srv.setTimeout(5000)',
      false,
    ],
    [
      "ts",
      "declared-handler",
      'import net from "node:net";const s=net.connect(443); function stop(){s.destroy()} s.setTimeout(5000,stop);',
      true,
    ],
    [
      "ts",
      "declared-listener",
      'import net from "node:net";const s=net.connect(443); function stop(){s.destroy()} s.once("timeout",stop);s.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "fake-rejection",
      'import net from "node:net";const s=net.connect(443); const reject=()=>log("idle");s.setTimeout(5000,()=>reject())',
      false,
    ],
    [
      "ts",
      "real-settlement",
      'import net from "node:net";const s=net.connect(443); new Promise((resolve,fail)=>s.setTimeout(5000,()=>fail(new Error("timeout"))))',
      true,
    ],
    [
      "ts",
      "nested-observer",
      'import net from "node:net";const s=net.connect(443); s.setTimeout(5000,()=>{function later(){s.destroy()} log(later);});',
      false,
    ],
    [
      "ts",
      "socket-notification",
      'import net from "node:net"; const socket = net.connect(443); socket.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "request-log",
      'import http from "node:http"; const req=http.request(url);req.setTimeout(5000, () => console.log("idle"));',
      false,
    ],
    [
      "ts",
      "session-observer",
      'import http2 from "node:http2";const c=http2.connect(url);c.setTimeout(5000, observe);',
      false,
    ],
    [
      "ts",
      "request-expiry",
      'import http from "node:http"; const req=http.request(url);req.once("timeout",()=>req.destroy()); req.setTimeout(5000);',
      true,
    ],
    [
      "ts",
      "socket-idle",
      'import net from "node:net"; const socket=net.connect(443);socket.on("timeout",log);socket.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "unrelated-expiry",
      'import net from "node:net"; const socket=net.connect(443);socket.setTimeout(5000,()=>other.destroy());',
      false,
    ],
    [
      "ts",
      "lexical-json",
      axiosImport +
        "function timeout(){} function local(){const timeout=0;}axios.get(url,{timeout:1000,...JSON.parse(JSON.stringify({timeout}))})",
      true,
    ],
    [
      "ts",
      "lexical-zero",
      axiosImport +
        "const timeout=0;axios.get(url,{timeout:1000,...JSON.parse(JSON.stringify({timeout}))})",
      false,
    ],
    [
      "ts",
      "known-options",
      axiosImport +
        "const body=JSON.stringify({timeout:5000});const init=JSON.parse(body);axios.request(init);",
      true,
    ],
    [
      "ts",
      "http-custom-json",
      'import { request } from "node:http"; request(JSON.parse(JSON.stringify({ timeout: 2500, toJSON() { return {}; } }))).once("timeout", function(){this.destroy()});',
      false,
    ],
    [
      "ts",
      "http-plain-json",
      'import { request } from "node:http"; request(JSON.parse(JSON.stringify({ timeout: 2500 }))).once("timeout", function(){this.destroy()});',
      true,
    ],
    ["ts", "opaque-send", "const payload={};payload.timeoutMs=5000;client.send(payload);", false],
    [
      "ts",
      "measurement-pause",
      'import timers from "node:timers/promises"; await timers.setTimeout(31_000);',
      false,
    ],
    [
      "ts",
      "namespace-pause",
      'import * as socket from "timers/promises"; await socket.setTimeout(5000);',
      false,
    ],
    [
      "ts",
      "imported-pause",
      'import { setTimeout as pause } from "node:timers/promises"; const withTimeout = pause; await withTimeout(5000, 42);',
      false,
    ],
    [
      "ts",
      "aliased-pause",
      'import timers from "node:timers/promises"; const sleep = timers.setTimeout; await sleep(5000);',
      false,
    ],
    [
      "ts",
      "unknown-timer",
      'import net from "node:net"; const socket = net.connect(443); function run(socket) { socket.setTimeout(5000); }',
      false,
    ],
    [
      "ts",
      "socket-deadline",
      'import net from "node:net"; const wire = net.connect(443); wire.setTimeout(5000, () => wire.destroy());',
      true,
    ],
    [
      "ts",
      "request-deadline",
      'import { request as send } from "node:https"; const req = send(url); req.setTimeout(5000, () => req.destroy());',
      true,
    ],
    [
      "ts",
      "client-deadline",
      'import * as http2 from "node:http2"; const client = http2.connect(url); client.setTimeout(5000, () => client.close());',
      true,
    ],
    ...(
      [
        ["http-get", 'import * as http from "node:http";const api=http;const send=api.get;'],
        ["http-request", 'import {request as send} from "http";'],
        ["https-get", 'import https from "node:https";const {get:send}=https;'],
        ["https-request", 'const {request:send}=require("node:https");'],
      ] as const
    ).flatMap(([name, setup]) =>
      (
        [
          [
            "signal-option",
            'const c=new AbortController();const req=send({timeout:5000,signal:c.signal});req.once("timeout",()=>c.abort());',
            true,
          ],
          [
            "signal-timer",
            "const c=new AbortController();const req=send(url,{signal:c.signal},observe);req.setTimeout(5000,()=>c.abort());",
            true,
          ],
          ["option-observe", 'const req=send(url,{timeout:5000}).once("timeout",observe);', false],
          [
            "option-destroy",
            'const req=send(url,{timeout:5000}).on("timeout",()=>req.destroy());',
            true,
          ],
          [
            "timer-abort",
            'const req=send(url).on("response",observe);const same=req;same.setTimeout(5000,()=>req.abort());',
            true,
          ],
          ["timer-observe", 'send(url).once("response",observe).setTimeout(5000,observe);', false],
        ] as const
      ).map(([mode, body, blocks]) => ["ts", name + "-" + mode, setup + body, blocks] as const),
    ),
    ...(
      [
        [
          "other-request",
          'const other=request(url);const r=request({timeout:5000});r.once("timeout",()=>other.destroy());',
          false,
        ],
        [
          "other-emitter",
          'const r=request({timeout:5000});other.once("timeout",()=>r.destroy());',
          false,
        ],
        [
          "other-controller",
          'const c=new AbortController();const r=request({timeout:5000});r.on("timeout",()=>c.abort());',
          false,
        ],
        ["response-action", "const r=request(url,{timeout:5000},()=>r.destroy());", false],
        ["request-end", 'const r=request({timeout:5000});r.on("timeout",()=>r.end());', false],
        [
          "chained-remove",
          'const stop=()=>r.destroy();const r=request({timeout:5000}).on("timeout",stop).off("timeout",stop);',
          false,
        ],
        [
          "maybe-remove",
          'const r=request({timeout:5000});const stop=()=>r.destroy();r.on("timeout",stop);if(flag)r.off("timeout",stop);',
          false,
        ],
        [
          "later-install",
          'async function run(){const r=request({timeout:5000});await ready();r.on("timeout",()=>r.destroy());}',
          false,
        ],
        [
          "replaced-duration",
          "const r=request({timeout:5000});r.setTimeout(configured,()=>r.destroy());",
          false,
        ],
        [
          "response-slot",
          'const r=request(url,{}, {timeout:5000});r.on("timeout",()=>r.destroy());',
          false,
        ],
        [
          "callback-property",
          'const cb=()=>{};cb.timeout=5000;const r=request(url,cb);r.on("timeout",()=>r.destroy());',
          false,
        ],
        [
          "stops-wait",
          'function run(){return new Promise((resolve,reject)=>request(url,{timeout:5000},resolve).once("timeout",reject))}',
          true,
        ],
        [
          "alias-listener",
          'const r=request({timeout:5000});const same=r;same.once("timeout",()=>r.abort());',
          true,
        ],
        [
          "opaque-result",
          'const r=request({timeout:5000}).other();r.on("timeout",()=>r.destroy());',
          false,
        ],
        [
          "conditional-stop",
          'const r=request({timeout:5000});r.on("timeout",()=>{if(flag)r.destroy()});',
          false,
        ],
        [
          "unknown-client",
          'const r=custom.get({timeout:5000});r.on("timeout",()=>r.destroy());',
          false,
        ],
        [
          "mixed-client",
          'const o={timeout:5000};const a=request(o);const b=custom.get(o);b.on("timeout",()=>a.destroy());',
          false,
        ],
      ] as const
    ).map(([name, body, blocks]) => ["ts", "http-" + name, httpImport + body, blocks] as const),
    ...(
      [
        [
          "end-destroy",
          'const r=request({timeout:5000}).end(body);r.once("timeout",()=>r.destroy());',
          true,
        ],
        [
          "end-notify",
          'const r=request({timeout:5000}).end(body);r.once("timeout",observe);',
          false,
        ],
        [
          "headers-end",
          'const r=request({timeout:5000}).setHeader("accept","*/*").end();r.prependOnceListener("timeout",()=>r.destroy());',
          true,
        ],
        [
          "non-fluent",
          'const r=request({timeout:5000}).getHeaders();r.on("timeout",()=>r.destroy());',
          false,
        ],
        [
          "replaced-end",
          'const r=request({timeout:5000});const alias=r.setMaxListeners(10);alias.end=custom;const x=r.end();x.on("timeout",()=>x.destroy());',
          false,
        ],
        [
          "end-remove",
          'const stop=()=>r.destroy();const r=request({timeout:5000}).on("timeout",stop).end().off("timeout",stop);',
          false,
        ],
      ] as const
    ).map(([name, body, blocks]) => ["ts", "http-" + name, httpImport + body, blocks] as const),
    ...(
      [
        [
          "aliases",
          'const a=c;const signal=a.signal;const o={signal};request({timeout:5000,...o}).end().on("timeout",()=>a.abort());',
          true,
        ],
        [
          "binding",
          'const {signal:s}=c;request({signal:s,timeout:5000}).once("timeout",()=>c.abort());',
          true,
        ],
        [
          "shorthand",
          'const AC=globalThis.AbortController;const local=new AC();const {signal}=local;new http.ClientRequest({signal,timeout:5000}).end().on("timeout",()=>local.abort());',
          true,
        ],
        [
          "other",
          'request({timeout:5000,signal:other.signal}).on("timeout",()=>c.abort());',
          false,
        ],
        [
          "wrong-slot",
          'request(url,{timeout:5000},{signal:c.signal}).on("timeout",()=>c.abort());',
          false,
        ],
        [
          "wrong-request",
          'const r=request({timeout:5000});request({signal:c.signal});r.on("timeout",()=>c.abort());',
          false,
        ],
        [
          "wrong-event",
          'request({signal:c.signal,timeout:5000}).on("response",()=>c.abort());',
          false,
        ],
        ["shadow", 'request({timeout:5000,signal:c.signal}).on("timeout",c=>c.abort());', false],
        [
          "shadow-constructor",
          'function send(AbortController){const local=new AbortController();request({timeout:5000,signal:local.signal}).on("timeout",()=>local.abort());}',
          false,
        ],
        [
          "opaque-spread",
          'request({signal:c.signal,...opts,timeout:5000}).on("timeout",()=>c.abort());',
          false,
        ],
        [
          "last-spread",
          'request({...opts,signal:c.signal,timeout:5000}).on("timeout",()=>c.abort());',
          true,
        ],
        ...(
          [
            ["replaced", "o.signal=other.signal"],
            ["maybe-write", "if(flag)o.signal=other.signal"],
            ["opaque-write", "o[key]=other.signal"],
            ["assign", "Object.assign(o,{signal:other.signal})"],
            ["delete", "delete o.signal"],
          ] as const
        ).map(
          ([name, mutation]) =>
            [
              name,
              "const o={signal:c.signal,timeout:5000};" +
                mutation +
                ';request(o).on("timeout",()=>c.abort());',
              false,
            ] as const,
        ),
        [
          "write",
          'const o={timeout:5000};o.signal=c.signal;request(o).on("timeout",()=>c.abort());o.signal=other.signal;',
          true,
        ],
        [
          "clone",
          'request(structuredClone({timeout:5000,signal:c.signal})).on("timeout",()=>c.abort());',
          false,
        ],
        [
          "json",
          'request(JSON.parse(JSON.stringify({timeout:5000,signal:c.signal}))).on("timeout",()=>c.abort());',
          false,
        ],
        [
          "replaced-abort",
          'c.abort=observe;request({timeout:5000,signal:c.signal}).on("timeout",()=>c.abort());',
          false,
        ],
        [
          "conditional",
          'request({timeout:5000,signal:c.signal}).on("timeout",()=>flag&&c.abort());',
          false,
        ],
      ] as const
    ).map(
      ([name, body, blocks]) =>
        [
          "ts",
          "http-signal-" + name,
          httpImport + "const c=new AbortController(),other=new AbortController();" + body,
          blocks,
        ] as const,
    ),
    ["ts", "callback-http", httpImport + "http.request(url, {timeout:5000}, onResponse)", false],
    [
      "ts",
      "callback-https",
      "import net from 'node:https';net.get({timeout:5000}, onResponse)",
      false,
    ],
    [
      "ts",
      "callback-named",
      "import {request as req} from 'node:http';req(url, {timeout:5000}, onResponse)",
      false,
    ],
    [
      "ts",
      "disabled-override",
      axiosImport +
        "const zero=0;const disabled=zero;axios.get(url,{timeout:1000,...JSON.parse(JSON.stringify({timeout:disabled}))})",
      false,
    ],
    ["sh", "timeout-wrapper", 'timeout "$budget" curl --max-time 30 "$url"', true],
    [
      "sh",
      "timeout-options",
      'timeout -k 5 "$budget" wget --timeout 20 "$url"',
      ["1 fixed timeout --kill-after 5", "1 fixed --timeout 20"],
    ],
    [
      "ts",
      "own-read",
      axiosImport +
        "const settings={timeout:configured}; const o={timeout:5000};while(true){try{o.timeout=settings.timeout;connect();break;}catch{break;}finally{close();}}axios.get(url,o)",
      false,
    ],
    [
      "ts",
      "separate-exits",
      axiosImport +
        "const a={},b={};while(true){try{if(flag){a.timeout=configured;break;}b.timeout=configured;break;}finally{axios.get(url,{timeout:5000,...a,...b});}}",
      false,
    ],
    ["ts", "plain-control", axiosImport + "const o={};o.timeout=5000;axios.get(url,o)", true],
    [
      "ts",
      "immutable-in-loop",
      axiosImport + "const o={timeout:5000};while(active){axios.get(url,o)}",
      true,
    ],
    ["ts", "conditional-direct", axiosImport + "if(active){axios.get(url,{timeout:5000})}", true],
    [
      "ts",
      "inner-finally",
      axiosImport +
        "async function run(){const opts={};while(true){try{try{opts.timeout=5000;await connect();return;}finally{opts.timeout=configured;}}catch{break;}finally{close();}}return axios.get(url,opts);}",
      false,
    ],
    [
      "ts",
      "config-read",
      axiosImport +
        "async function run(){const opts={timeout:5000};while(true){try{opts.timeout=settings.network.timeout;await connect();return;}catch{break;}finally{close();}}return axios.get(url,opts);}",
      false,
    ],
    [
      "ts",
      "catch-fallback",
      axiosImport +
        "async function run(){ const opts={};while(true){try{opts.timeout=5000;await connect();return;}catch{break;}finally{close();}}return axios.get(url,opts);}",
      false,
    ],
    [
      "ts",
      "catch-cleanup",
      axiosImport +
        "async function run(){const opts={};while(true){try{opts.timeout=5000;await connect();return;}catch{break;}finally{opts.timeout=cfg.value;}}return axios.get(url,opts);}",
      false,
    ],
    [
      "ts",
      "cleanup-override",
      axiosImport +
        "const opts={};while(true){try{opts.timeout=5000;break;}finally{opts.timeout=cfg.timeout;}}axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "cleanup-fixed",
      axiosImport +
        "const opts={};while(true){try{opts.timeout=cfg.timeout;break;}finally{opts.timeout=5000;}}axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "cleanup-read",
      axiosImport +
        "const opts={};while(true){try{opts.timeout=5000;break;}finally{close();}}axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "try-break",
      axiosImport +
        "async function run(){while(true){try{await connect();break;}catch(error){log(error);}}axios.get(url,{timeout:5000});}",
      true,
    ],
    [
      "ts",
      "next-cycle",
      axiosImport +
        "const opts={};while(true){if(ready())break;opts.timeout=5000;}axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "reset-before-break",
      axiosImport +
        "const opts={};for(;;){opts.timeout=cfg.timeout;if(ready())break;opts.timeout=5000;}axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "loop-local",
      axiosImport +
        "const opts={};for(;;){if(ready()){axios.get(url,opts);break;}opts.timeout=5000;}",
      false,
    ],
    [
      "ts",
      "break-first",
      axiosImport +
        "const o={timeout:5000};while(true){ if(ready())break; o.timeout=cfg.value;}axios.get(url,o);",
      false,
    ],
    [
      "ts",
      "break-later",
      axiosImport + "const o={timeout:5000};for(;;){o.timeout=cfg.value;break;}axios.get(url,o);",
      false,
    ],
    [
      "ts",
      "replacement-write",
      axiosImport +
        "function run(input){input={}; input.timeout=5000;return axios.get(url,input);}",
      true,
    ],
    [
      "ts",
      "replacement-overwrite",
      axiosImport +
        "function run(input){input={timeout:5000};input.timeout=cfg.timeout;return axios.get(url,input);}",
      false,
    ],
    [
      "ts",
      "hoisted",
      axiosImport +
        "function run(){return send();function send(){return axios.get(url,{timeout:5000});}}",
      true,
    ],
    [
      "ts",
      "same-parameter",
      axiosImport +
        "function run(input){ const payload=input; payload.timeout=5000;input={timeout:cfg.timeout};return axios.post(url,payload,input);}",
      false,
    ],
    [
      "ts",
      "alias-destructured",
      axiosImport +
        "function send({options}) { const opts=options; opts.timeout=5000;return axios.get(url,opts);}",
      true,
    ],
    [
      "ts",
      "required-loop",
      axiosImport +
        "const opts={timeout:5000};for(;;){opts.timeout=cfg.timeout;if(ready())break;} axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "while-true",
      axiosImport +
        "const opts={timeout:5000};while(true){opts.timeout=cfg.timeout;if(ready())break;} axios.get(url,opts);",
      false,
    ],
    [
      "ts",
      "early-response",
      axiosImport +
        "function report(){const opts={}; if(!url){opts.timeout=5000;return Response.json(opts)} return axios.get(url,opts)}",
      false,
    ],
    [
      "ts",
      "early-throw",
      axiosImport +
        "const opts={}; if(!url){opts.timeout=5000;throw Error()}else{opts.timeout=cfg.timeout;} axios.get(url,opts)",
      false,
    ],
    [
      "ts",
      "skipped-loop",
      axiosImport +
        "const opts={timeout:5000};for(const item of items){opts.timeout=item.timeout;}axios.get(url,opts)",
      false,
    ],
    [
      "ts",
      "skipped-while",
      axiosImport +
        "const opts={timeout:5000};while(ready){opts.timeout=cfg.timeout;}axios.get(url,opts)",
      false,
    ],
    [
      "ts",
      "parameter-overwrite",
      axiosImport +
        "function run(input){const alias=input;alias.timeout=5000;input.timeout=cfg.timeout;return axios.get(url,alias);}",
      null,
    ],
    [
      "ts",
      "parameter-after",
      axiosImport +
        "function run(input){const alias=input;input.timeout=5000;return axios.get(url,alias);}",
      true,
    ],
    [
      "ts",
      "parameter-alias",
      axiosImport +
        "function send(input) { const opts = input; opts.timeout = 5000; return axios.get(url, opts); }",
      true,
    ],
    [
      "ts",
      "exhaustive-write",
      axiosImport +
        "const o={}; o.timeout=5000; if(flag){o.timeout=a;} else {o.timeout=b;} axios.get(url,o);",
      false,
    ],
    [
      "ts",
      "exhaustive-inline",
      axiosImport +
        "const o={timeout:5000}; if(flag)o.timeout=a; else o.timeout=b; axios.request(o);",
      false,
    ],
    [
      "ts",
      "selective-write",
      axiosImport +
        "const o={};o.timeout=5000;if(flag){o.timeout=a;}else{o.headers=b;}axios.request(o);",
      false,
    ],
    [
      "ts",
      "option-identity",
      axiosImport +
        "const opts={};opts.timeout=5000;const alias=opts;opts.timeout=cfg.timeout;axios.get(url,alias)",
      null,
    ],
    [
      "ts",
      "option-write-alias",
      axiosImport + "const opts={};const alias=opts;alias.timeout=5000;axios.get(url,opts)",
      true,
    ],
    [
      "ts",
      "option-copy",
      axiosImport +
        "const opts={};opts.timeout=5000;const copy={...opts};opts.timeout=cfg.timeout;axios.get(url,copy)",
      true,
    ],
    [
      "ts",
      "option-branch",
      axiosImport +
        "const opts={timeout:cfg.value};opts.timeout=5000;if(flag){opts.timeout=cfg.other;}axios.get(url,opts)",
      false,
    ],
    [
      "ts",
      "option-counter",
      axiosImport + "const opts={};opts.timeoutRetries=3;axios.get(url,opts)",
      null,
    ],
    ["ts", "option-counter-inline", axiosImport + "axios.get(url,{timeoutRetries:3});", null],
    [
      "ts",
      "overwrite",
      'const http=require("axios");const opts={timeout:5000};opts.timeout=cfg.timeout ?? opts.timeout;http(opts);',
      false,
    ],
    [
      "ts",
      "overwrite-key",
      axiosImport + 'const opts={timeout:5000};opts["timeout"]=cfg.value;axios.request(opts)',
      false,
    ],
    [
      "ts",
      "overwrite-unrelated",
      axiosImport + "const opts={timeout:5000};opts.headers=headers;axios.request(opts)",
      true,
    ],
    [
      "ts",
      "read-before-write",
      axiosImport +
        "const opts={timeout:5000};axios.request(opts);opts.timeout=cfg.timeout;axios.request(opts)",
      true,
    ],
    [
      "ts",
      "overwrite-fallback",
      axiosImport +
        "const opts={timeout:5000};if(enabled){opts.timeout=cfg.timeout;}axios.request(opts)",
      false,
    ],
    [
      "cjs",
      "destructured-exec",
      'const {execFileSync} = require("node:child_process"); execFileSync("tar", args, {encoding:"utf8", timeout:5000})',
      true,
    ],
    [
      "cjs",
      "renamed-exec",
      'const {execFile: run} = require("child_process"); run(file, args, {timeout:5000}, callback)',
      true,
    ],
    [
      "cjs",
      "scoped-request",
      'function fetch() { const {request: send} = require("node:https"); send(url, {timeout:5000}).once("timeout", function(){this.destroy()}) } function log() { const {request: send} = require("example"); send(url, options) }',
      true,
    ],
    [
      "cjs",
      "shadowed-exec",
      'const {execFile: run} = require("node:child_process"); function log(run) { run(file, args, {timeout:5000}) }',
      false,
    ],
    [
      "cjs",
      "shadowed-loader",
      'function load(require) { const {execFile} = require("node:child_process"); execFile(file, {timeout:5000}) }',
      false,
    ],
    [
      "cjs",
      "dynamic-loader",
      "const {execFile} = require(moduleId); execFile(file, {timeout:5000})",
      false,
    ],
    [
      "cjs",
      "mutable-exec",
      'let {execFile: run} = require("node:child_process"); run = log; run(file, {timeout:5000})',
      false,
    ],
    [
      "cjs",
      "defaulted-exec",
      'const {execFile: run = log} = require("node:child_process"); run(file, {timeout:5000})',
      false,
    ],
    [
      "cjs",
      "post-payload",
      'const {post: send} = require("axios"); send(url, {timeout:5000}, options)',
      false,
    ],
    [
      "cjs",
      "post-options",
      'const {post: send} = require("axios"); send(url, payload, {timeout:5000})',
      true,
    ],
    [
      "cjs",
      "alias-exec",
      'const {execFile} = require("node:child_process"); const run = execFile; run(file, args, {timeout:5000})',
      true,
    ],
    [
      "cjs",
      "relative-deadline",
      'const {fetchWithTimeout: fetch} = require("../src/utils/fetch-timeout.js"); fetch(url, options, 5000)',
      true,
    ],
    [
      "cjs",
      "verified-cancellation",
      'const {request} = require("node:https"); const req = request(url); setTimeout(() => req.destroy(), 5000)',
      true,
    ],
    ["ts", "cjs-direct", 'const axios = require("axios");axios({url,timeout:5000})', true],
    ["ts", "cjs-factory", 'const http = require("axios");http.create({timeout:5000})', false],
    [
      "ts",
      "cjs-factory-request",
      'const http = require("axios");http.create({timeout:5000}).get(url)',
      true,
    ],
    ["ts", "cjs-data", 'const axios = require("example");axios({timeout:5000})', false],
    [
      "ts",
      "cjs-nested",
      'function send(require){const http=require("axios");http.create({timeout:5000})}',
      false,
    ],
    [
      "ts",
      "cjs-shadow",
      'const http = require("axios");function report(http){http.create({timeout:5000})}',
      false,
    ],
    [
      "ts",
      "serialize-import",
      'import {toFormData} from "axios";toFormData({timeout:5000})',
      false,
    ],
    [
      "ts",
      "serialize-alias",
      'import {toFormData as axios} from "axios";axios({timeout:5000})',
      false,
    ],
    ["ts", "default-alias", 'import {default as api} from "axios";api({timeout:5000})', true],
    ["ts", "import-spawn", "import { spawn } from 'bun';spawn({cmd,timeout:5000});", true],
    [
      "ts",
      "alias-spawn",
      "import { spawnSync as executeFile } from 'bun';executeFile({cmd,timeout:5000});",
      true,
    ],
    [
      "ts",
      "namespace-spawn",
      "import * as runtime from 'bun';runtime.spawnSync({cmd,timeout:5000});",
      true,
    ],
    ["ts", "default-spawn", "import runtime from 'bun';runtime.spawn({cmd,timeout:5000});", true],
    [
      "ts",
      "shadowed-import",
      "import {spawn} from 'bun';function f(spawn){spawn({timeoutMs:5000})}",
      false,
    ],
    ["ts", "fake-import", "import {spawn} from 'example';spawn({timeoutMs:5000})", false],
    [
      "ts",
      "other-import",
      "import { spawn as launch } from 'node:child_process';launch(cmd,args,{timeout:5000});",
      true,
    ],
    ["ts", "opaque-spawn", "jobs.spawn({timeoutMs:5000})", false],
    ["ts", "opaque-sync", "jobs.spawnSync({timeout:5000})", false],
    ["ts", "global-spawn", "globalThis.Bun.spawn({cmd:args, timeout:5000})", true],
    ["ts", "shadowed-spawn", "function report(Bun){Bun.spawn({timeoutMs:5000})}", false],
    ["ts", "spawn-single", 'Bun.spawn({cmd:["sleep","10"],timeout:5000})', true],
    ["ts", "spawn-sync-single", 'Bun.spawnSync({cmd:["sleep","10"],timeout:5000})', true],
    ["ts", "spawn-argv", processImport + "spawn(command,args,{timeout:5000})", true],
    ["ts", "spawn-split", "Bun.spawn(args,{timeout:5000})", true],
    ["ts", "spawn-default", "Bun.spawn({cmd:args,timeout:cfg.timeout ?? 5000})", null],
    ["ts", "callback", processImport + "exec(command, {timeout:5000}, callback)", true],
    ["ts", "exec-file", processImport + "execFile(file,args,{timeout:5000}, callback)", true],
    ["ts", "exec-simple", processImport + "childProcess.execFile(file,{timeout:5000}, cb)", true],
    [
      "ts",
      "exec-overrides",
      processImport + "exec(cmd, {timeout:cfg.timeout ?? 5000}, callback)",
      null,
    ],
    [
      "ts",
      "json-overrides",
      axiosImport +
        "axios.get(url,{timeout:1000,...JSON.parse(JSON.stringify({timeout:cfg.timeout ?? 5000}))})",
      false,
    ],
    [
      "ts",
      "json-omission",
      axiosImport +
        "axios.get(url,{timeout:1000,...JSON.parse(JSON.stringify({timeout:undefined}))})",
      true,
    ],
    ["ts", "alias-factory", 'import http from "axios";http.create({timeout:5000})', false],
    [
      "ts",
      "alias-factory-request",
      'import http from "axios";http.create({timeout:5000}).get(url)',
      true,
    ],
    [
      "ts",
      "alias-shadow",
      'import http from "axios";function render(http){http.create({timeout:5000})}',
      false,
    ],
    ["ts", "alias-direct", 'import api from "axios";api({timeout:5000})', true],
    ["sh", "sudo", "sudo -u service curl --max-time 30 https://example.test", true],
    ["sh", "env", "env -u HTTP_PROXY curl --max-time 30 https://example.test", true],
    [
      "sh",
      "wrappers",
      "sudo -u service env --unset VAR /usr/bin/curl --max-time 30 example.test",
      true,
    ],
    ["sh", "shell-print", "env -u var printf '%s' '--max-time=30'", false],
    ["sh", "boolean-before", "wget --spider --timeout 30 https://example.test", true],
    ["sh", "non-network", "logger --timeout=30", false],
    ["sh", "network-flag", "wget --no-verbose --read-timeout=31 example.test", true],
    [
      "ts",
      "imported",
      'import http from "axios";http.post(url,{timeoutMs:5000},{timeout:cfg.timeoutMs});',
      false,
    ],
    [
      "ts",
      "imported-instance",
      'import http from "axios";const api = http.create(); api.patch(url,{timeoutMs:5000});',
      false,
    ],
    ["ts", "imported-config", 'import http from "axios";http.post(url,body,{timeout:5000})', true],
    ["ts", "local-write", "function write(sample) { log(sample) } write({timeoutMs:5000});", false],
    [
      "ts",
      "local-request",
      "function request(options) { log(options) } const o={timeout:5000};request(o);",
      false,
    ],
    ["ts", "unbound-http", "http.request({timeout:5000});", false],
    ["ts", "unknown-method", "diagnostics.post(url, body, {timeout:5000});", false],
    ["ts", "unknown-browser", "history.click({timeout:5000});", false],
    ["ts", "unknown-spawn", "logger.spawn(cmd, args, {timeout:5000});", false],
    ["ts", "ignored-field", httpImport + "request({timeoutMs:5000});", false],
    [
      "ts",
      "local-client",
      "class DiagnosticClient {} new DiagnosticClient({timeout:5000});",
      false,
    ],
    [
      "ts",
      "method-shadow",
      'import http from "node:http";function show(http){http.request({timeout:5000})}',
      false,
    ],
    ["ts", "imported-client", 'import SDK from "openai";new SDK({timeout:5000});', true],
    ["ts", "fake-sdk", 'import {request as send} from "example";send({timeout:5000});', false],
    [
      "ts",
      "http-write",
      'import {request as write} from "node:http";const o={};o.timeout=5000;write(o).once("timeout", function(){this.destroy()});',
      true,
    ],
    ["py", "record", "def record_sample(**fields): pass\nrecord_sample(timeout=5000)", false],
    ["py", "local-request", "def request(**fields): pass\nsend=request\nsend(timeout=5000)", false],
    ["py", "unknown-method", "diagnostic.get(url, timeout=5000)", false],
    ["py", "unbound", "requests.get(url, timeout=5000)", false],
    [
      "py",
      "shadowed",
      "import requests\ndef show(requests):\n    requests.get(url, timeout=5000)",
      false,
    ],
    [
      "py",
      "rebound",
      "from urllib.request import urlopen as send\nsend=sample\nsend(url, timeout=5000)",
      false,
    ],
    ["py", "module-alias", "import requests as transport\ntransport.get(url, timeout=5000)", true],
    [
      "py",
      "function-alias",
      "from urllib.request import urlopen as send\nsend(url, timeout=5000)",
      true,
    ],
    ["rs", "local-send", "let opts = Options { timeout: 30 }; audit.send(opts);", false],
    ["rs", "local-timeout", "record.timeout(Duration::from_secs(30));", false],
    ["kt", "local-request", "diagnostic.request(timeout = 30)", false],
    ["swift", "local-request", "diagnostic.request(timeoutInterval: 30)", false],
    [
      "ts",
      "gateway-call",
      'import {callGateway as send} from "../src/gateway/call.js";send({timeoutMs:5000})',
      true,
    ],
    ["ts", "opaque-handler", "function arm(onTimeout) { setTimeout(onTimeout, 5000) }", false],
    [
      "ts",
      "forwarded-handler",
      'import {setSafeTimeout as schedule} from "../src/utils/timer-delay.js"; function arm(onTimeout) { const stop = onTimeout; schedule(() => { notify(); stop() }, 5000) }',
      false,
    ],
    [
      "cjs",
      "timer-handler",
      'const {setTimeout: schedule} = require("node:timers"); function arm(onTimeout) { schedule(() => onTimeout(), 5000) }',
      false,
    ],
    [
      "ts",
      "shadowed-handler",
      "const onTimeout = () => new AbortController().abort(); function arm(onTimeout) { const handler = onTimeout; setTimeout(handler, 5000) }",
      false,
    ],
    ...abortTimers(
      "mixed-timeout-handler",
      "const gate = new AbortController(); function arm(onTimeout) { setTimeout(() => { onTimeout(); gate.abort() }, 5000) }",
    ),
    [
      "ts",
      "implemented-notification",
      "function onTimeout() { notify() } setTimeout(onTimeout, 5000)",
      null,
    ],
    ["ts", "named-sleep", "new Promise(onTimeout => setTimeout(() => onTimeout(), 5000))", null],
    [
      "ts",
      "named-resolver",
      "const {resolve: onTimeout} = Promise.withResolvers(); setTimeout(onTimeout, 5000)",
      null,
    ],
    [
      "ts",
      "named-race",
      "const {resolve: onTimeout, promise} = Promise.withResolvers(); setTimeout(onTimeout, 5000); Promise.race([job(), promise])",
      true,
    ],
    ["ts", "ordinary-callback", "function schedule(notify) { setTimeout(notify, 5000) }", null],
    ...abortTimers(
      "aliased-termination",
      "const gate = new AbortController(); function onTimeout() { gate.abort() } const stop = onTimeout; setTimeout(stop, 5000)",
    ),
    [
      "ts",
      "reassigned-handler",
      "const gate = new AbortController(); function onTimeout() { gate.abort() } onTimeout = report; setTimeout(onTimeout, 5000)",
      false,
    ],
    [
      "ts",
      "unverified-abort",
      "function stopLater(job) { setTimeout(() => job.abort(), 5000) }",
      false,
    ],
    [
      "ts",
      "unverified-destroy",
      'import { setTimeout as schedule } from "node:timers"; function arm(job) { schedule(() => job.stream.destroy(), 5000) }',
      false,
    ],
    [
      "ts",
      "declared-abort",
      "function schedule(task) { function stop() { task.abort() } setTimeout(stop, 5000) }",
      false,
    ],
    ...abortTimers(
      "unverified-before-proven",
      "const gate = new AbortController(); function arm(job) { setTimeout(() => { job.abort(); gate.abort() }, 5000) }",
    ),
    ...abortTimers(
      "unverified-after-proven",
      "const gate = new AbortController(); function arm(job) { setTimeout(() => { gate.abort(); job.abort() }, 5000) }",
    ),
    [
      "ts",
      "mixed-rejection",
      "new Promise((ok, fail) => setTimeout(() => { unknown.close(); fail(Error()) }, 5000))",
      true,
    ],
    [
      "ts",
      "clock-transport",
      'import { request } from "node:https"; const req = request(url); setTimeout(() => req.destroy(), 5000)',
      true,
    ],
    ["ts", "bare-notification", "setTimeout(() => notify('abort', () => job.abort()), 5000)", null],
    [
      "ts",
      "deferred-notification",
      "const gate = Promise.withResolvers(); setTimeout(() => { notify(); gate.resolve() }, 5000); await gate.promise",
      null,
    ],
    [
      "ts",
      "request-completion",
      'import { request } from "node:https"; const req = request(url); setTimeout(() => req.end(), 5000)',
      false,
    ],
    [
      "ts",
      "unsupported-transport-abort",
      'import { connect } from "node:net"; const stream = connect(port); setTimeout(() => stream.abort(), 5000)',
      false,
    ],
    [
      "ts",
      "replaced-controller",
      "function arm(job) { const gate = new AbortController(); job = gate; job = supplied; setTimeout(() => job.abort(), 5000) }",
      false,
    ],
    ["ts", "sleep", "await new Promise(resolve => setTimeout(resolve, 5000))", null],
    ["ts", "wrapped-sleep", "await new Promise(end => setTimeout(() => end(), 5000))", null],
    ["ts", "raced-sleep", "Promise.race([job(), new Promise(end => setTimeout(end, 5000))])", true],
    [
      "ts",
      "aliased-racer",
      "const delay = new Promise(end => { const finish = end; setTimeout(() => finish(), 5000) }); const limit = delay; Promise.race([limit, job()])",
      true,
    ],
    [
      "ts",
      "only-racer",
      "const delay = new Promise(end => setTimeout(end, 5000)); Promise.race([delay, delay])",
      null,
    ],
    [
      "ts",
      "fake-race",
      "const delay = new Promise(end => setTimeout(end, 5000)); function run(Promise) { Promise.race([job(), delay]) }",
      null,
    ],
    [
      "ts",
      "deferred-sleep",
      "const {resolve: end, promise} = Promise.withResolvers(); setTimeout(end, 5000); await promise",
      null,
    ],
    [
      "ts",
      "deferred-race",
      "const {resolve: end, promise: limit} = Promise.withResolvers(); setTimeout(() => end(), 5000); Promise.race([job(), limit])",
      true,
    ],
    [
      "ts",
      "deferred-member",
      "const gate = Promise.withResolvers(); setTimeout(gate.resolve, 5000); Promise.race([job(), gate.promise])",
      true,
    ],
    [
      "ts",
      "other-deferred",
      "const {resolve, promise} = Promise.withResolvers(); setTimeout(resolve, 5000); { const {promise} = Promise.withResolvers(); Promise.race([job(), promise]) }",
      null,
    ],
    [
      "ts",
      "member-reject",
      "const gate = Promise.withResolvers(); setTimeout(() => gate.reject(Error()), 5000)",
      true,
    ],
    [
      "ts",
      "local-settlement",
      "const gate = { reject: notify }; setTimeout(() => gate.reject(), 5000)",
      null,
    ],
    ["ts", "shadowed-signal", "function show(AbortSignal){AbortSignal.timeout(5000)}", false],
    [
      "ts",
      "local-helper",
      "function withTimeout(work, sample) {log(sample)} withTimeout(job, 5000)",
      false,
    ],
    [
      "ts",
      "shadowed-timer",
      "const c=new AbortController();function show(setTimeout){setTimeout(()=>c.abort(),5000)}",
      false,
    ],
    [
      "ts",
      "settling-timer",
      "new Promise((resolve,reject)=>setTimeout(()=>reject(Error()),5000))",
      true,
    ],
    [
      "rs",
      "other-field",
      "let opts=Options {timeout: 30}; tokio::time::timeout(Duration::from_secs(opts.sample), work);",
      false,
    ],
    [
      "rs",
      "transformed",
      "let opts=Options {timeout: 30}; tokio::time::timeout(Duration::from_secs(opts.timeout).min(limit), work);",
      false,
    ],
    ["ts", "unknown", "publishDiagnostics({timeoutMs: 5000});", false],
    ["ts", "unknown-class", "new EventDetail({timeoutMs:5000});", false],
    ["ts", "inspected-call", "inspect({timeoutMs:5000})", false],
    [
      "ts",
      "unknown-shared",
      axiosImport + "const p={timeout: 5000}; display(p); axios.request(p);",
      true,
    ],
    [
      "ts",
      "custom",
      axiosImport +
        "function send(structuredClone){axios.request(structuredClone({timeout:5400}))}",
      false,
    ],
    [
      "rs",
      "construct",
      "tokio::time::timeout(Duration::from_secs(ClientOptions { timeout: 30 }.timeout), work);",
      true,
    ],
    [
      "rs",
      "qualified",
      "tokio::time::timeout(Duration::from_secs(http::ClientOptions { timeout: 30 }.timeout), work);",
      true,
    ],
    ["rs", "construct-data", "Report::new(ReportOptions { timeout: 30 });", false],
    ["sh", "ipv4", "curl --ipv4 --max-time 30 example.test", true],
    ["sh", "transport", "curl -4 --http2 --tlsv1.2 --connect-timeout 3 example.test", true],
    ["sh", "operand-flag", "curl --data-binary '--timeout=35' example.test", false],
    ["sh", "logger", "logger 'timeout 30'", false],
    ["sh", "bare", "timeout 15 curl example.test", true],
    ["sh", "literal", "tool '--max-time 60'", false],
    [
      "rs",
      "tracing",
      "let opts = RequestOptions {timeout: 30}; tracing::debug!(?opts); tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "rs",
      "debug",
      'let opts = RequestOptions {timeout: 30}; println!("{:?}", opts); tokio::time::timeout(Duration::from_secs(opts.timeout), work);',
      true,
    ],
    [
      "rs",
      "report",
      "let report = Report { timeout: 30 }; serde_json::to_string(&report)?;",
      false,
    ],
    ["rs", "serial", "serde_json::to_value(Report { timeout: 30 });", false],
    [
      "rs",
      "borrow-serial",
      "let opts = RequestOptions {timeout: 30}; serde_json::to_string(&opts);tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    ["rs", "unproven", "let report = Report {timeout: 30}; log_report(&report);", false],
    [
      "ts",
      "axios-data",
      axiosImport + "axios.post(url, {timeout: 5000}, {timeout: cfg.timeout})",
      false,
    ],
    ["ts", "axios-init", axiosImport + "axios.post(url, data, {timeout: 5000})", true],
    [
      "ts",
      "axios-instance",
      axiosImport + "const api = axios.create({}); api.patch(url, {timeout: 5000})",
      false,
    ],
    ...(
      [
        ["read", "const api=axios.create({});api.get(url,{timeout:5000})", true],
        ["write", "const api=axios.create();api.patch(url,data,{timeout:5000})", true],
        ["form-data", "const api=axios.create();api.putForm(url,{timeout:5000})", false],
        ["form-options", "const api=axios.create();api.putForm(url,data,{timeout:5000})", true],
        ["callable", "const api=axios.create();api({url,timeout:5000})", true],
        [
          "method-alias",
          "const api=axios.create();const send=api.head;send(url,{timeout:5000})",
          true,
        ],
        [
          "receiver-alias",
          "const api=axios.create();const other=api;other.delete(url,{timeout:5000})",
          true,
        ],
        [
          "shadow",
          "const api=axios.create();function report(api){api.get(url,{timeout:5000})}",
          false,
        ],
        ["fake", "const api=diagnostic.create();api.get(url,{timeout:5000})", false],
        [
          "replaced-method",
          "const api=axios.create();const alias=api;alias.get=record;api.get(url,{timeout:5000})",
          false,
        ],
        [
          "replaced-factory",
          "axios.create=makeSample;const api=axios.create();api.get(url,{timeout:5000})",
          false,
        ],
        ["rebound", "let api=axios.create();api=diagnostic;api.get(url,{timeout:5000})", false],
        [
          "factory-shadow",
          "function run(axios){const api=axios.create();api.get(url,{timeout:5000})}",
          false,
        ],
      ] as const
    ).map(
      ([name, body, blocks]) =>
        ["ts", "axios-created-" + name, axiosImport + body, blocks] as const,
    ),
    [
      "ts",
      "axios-factory-alias",
      'import {default as http} from "axios";const client=http;const make=client.create;const api=make();api.request(url,{timeout:5000})',
      true,
    ],
    [
      "ts",
      "axios-unrelated-export",
      'import {toFormData as factory} from "axios";const api=factory({});api.get(url,{timeout:5000})',
      false,
    ],
    ...(
      [
        [
          "import",
          "use tokio::time::timeout; timeout(std::time::Duration::from_secs(30),work);",
          true,
        ],
        [
          "renamed",
          "use tokio::time::timeout as wait; wait(std::time::Duration::from_millis(30),work);",
          true,
        ],
        [
          "module",
          "use tokio::time as clock; clock::timeout(std::time::Duration::from_secs(30),work);",
          true,
        ],
        [
          "duration",
          "use tokio::time::{timeout,Duration as Span}; timeout(Span::from_millis(30),work);",
          true,
        ],
        [
          "field",
          "use tokio::time::timeout as wait; let opts=Options { timeout: 30 }; wait(std::time::Duration::from_secs(opts.timeout),work);",
          true,
        ],
        [
          "typed-duration",
          "use std::time::Duration;use tokio::time::timeout;fn run(other:Duration){timeout(Duration::from_secs(30),work);}",
          true,
        ],
        [
          "direct-field",
          "use tokio::time::timeout;let opts=Options { timeout: 30 }; timeout(std::time::Duration::from_secs(opts.timeout),work);",
          true,
        ],
        [
          "inside",
          "fn run(){use tokio::time::timeout; timeout(std::time::Duration::from_secs(30),work);}",
          true,
        ],
        [
          "generic-duration",
          "use tokio::time::timeout;fn run<Duration:Sample>(){timeout(Duration::from_secs(30),work);}",
          false,
        ],
        [
          "local-module",
          "mod tokio;use tokio::time::timeout;timeout(std::time::Duration::from_secs(30),work);",
          false,
        ],
        [
          "adjusted",
          "use tokio::time::timeout; timeout(std::time::Duration::from_secs(30).min(limit),work);",
          false,
        ],
        [
          "unrelated",
          "use sample::timeout; timeout(std::time::Duration::from_secs(30),work);",
          false,
        ],
        [
          "local",
          "fn timeout(a: Span,b: Job){} timeout(std::time::Duration::from_secs(30),work);",
          false,
        ],
        [
          "shadow",
          "use tokio::time::timeout as wait; fn run(wait: Callback){wait(std::time::Duration::from_secs(30),work);}",
          false,
        ],
        [
          "local-duration",
          "use tokio::time::timeout; type Duration=Sample; timeout(Duration::from_secs(30),work);",
          false,
        ],
        [
          "unrelated-duration",
          "use metrics::Duration; tokio::time::timeout(Duration::from_secs(30),work);",
          false,
        ],
        [
          "qualified-duration",
          "struct Duration; tokio::time::timeout(std::time::Duration::from_secs(30),work);",
          true,
        ],
        [
          "nested-import",
          "fn one(){use tokio::time::timeout;} fn two(){timeout(std::time::Duration::from_secs(30),work);}",
          false,
        ],
      ] as const
    ).map(([name, source, blocks]) => ["rs", "tokio-consumer-" + name, source, blocks] as const),
    ["ts", "axios-form", axiosImport + "axios.putForm(url, {timeout: 5000})", false],
    ["ts", "axios-read", axiosImport + "axios.get(url,{timeout:5000})", true],
    [
      "ts",
      "browser-post",
      'import type { Page } from "playwright"; function run(page: Page) { page.request.post(url,{timeout:5000}) }',
      true,
    ],
    ...(
      [
        ["selector", "page.waitForSelector(selector, {timeout:5000})", true],
        ["load", "page.waitForLoadState(undefined, {timeout:5000})", true],
        ["load-data", "page.waitForLoadState({timeout:5000})", false],
        ["navigation", "page.waitForNavigation({timeout:5000})", true],
        ["request-wait", "page.waitForRequest(url, {timeout:5000})", true],
        ["response", "page.waitForResponse(predicate, {timeout:5000})", true],
        ["url", "page.waitForURL(url, {timeout:5000})", true],
        ["event", 'const opts = {timeout:5000}; page.waitForEvent("popup", opts)', true],
        [
          "event-predicate",
          'const pred=()=>true; pred.timeout=5000; page.waitForEvent("popup", pred)',
          false,
        ],
        ["page-function", "page.waitForFunction(fn, undefined, {timeout:5000})", true],
        ["function-data", "page.waitForFunction(fn, {timeout:5000})", false],
        ["spread-args", "page.waitForFunction(...args, arg, {timeout:5000})", false],
        ["locator-function", "locator.waitForFunction(fn, arg, {timeout:5000})", true],
        ["locator-wait", 'page.getByRole("button").waitFor({timeout:5000})', true],
        ["locator-selector", "locator.waitForSelector(selector, {timeout:5000})", false],
        ["page-locator-method", "page.waitFor(selector, {timeout:5000})", false],
        ["unknown-method", "page.waitForMetadata(selector, {timeout:5000})", false],
        [
          "shadowed-page",
          "function other(page) {page.waitForSelector(selector, {timeout:5000})}",
          false,
        ],
        ["browser-delay", "page.waitForTimeout(5000)", false],
      ] as const
    ).map(
      ([name, call, blocks]) => ["ts", `playwright-${name}`, browserWait(call), blocks] as const,
    ),
    ...(
      [
        ["chain", 'page.locator("button").click(opts)', true],
        ["bound", 'const loc = page.locator("button"); loc.click(opts)', true],
        [
          "hostage",
          'const back = page.locator(".settings-sidebar__back").filter({ visible: true }).first(); back.click(opts)',
          true,
        ],
        ["payloads", 'page.locator("openclaw-app-shell").waitFor(opts)', true],
        [
          "aliases",
          'type Screen = PW.Page; const tab: Screen = page; const alias = tab; alias.getByTestId("field").nth(1).fill("x", opts)',
          true,
        ],
        [
          "inferred-page",
          'const context = await browser.newContext(); const tab = await context.newPage(); tab.locator("button").first().click(opts)',
          true,
        ],
        [
          "frame-owner",
          'page.frameLocator("iframe").first().owner().contentFrame().getByLabel("Name").press("Enter", opts)',
          true,
        ],
        ["frame", 'page.mainFrame().getByText("Ok").last().hover(opts)', true],
        [
          "typed-locator",
          "type Field = Locator; const field: Field = locator; field.clear(opts)",
          true,
        ],
        [
          "compose",
          'locator.and(page.getByTitle("Ok")).describe("action").scrollIntoViewIfNeeded(opts)',
          true,
        ],
        ["evaluate-options", "locator.evaluate(fn, data, opts)", true],
        ["dispatch-options", "page.dispatchEvent(selector, event, data, opts)", true],
        ["request-alias", "const tab = page; tab.request.post(url, opts)", true],
        ["selector-options", 'page.locator("button", opts).click()', false],
        ["filter-options", 'page.locator("button").filter(opts).click()', false],
        ["fill-data", "locator.fill(opts)", false],
        ["evaluate-data", "locator.evaluate(fn, opts)", false],
        ["dispatch-data", "page.dispatchEvent(selector, event, opts)", false],
        ["wrong-owner", 'page.frameLocator("iframe").click(opts)', false],
        ["fabricated", 'page.getByOther("name").click(opts)', false],
        ["page-only-producer", 'locator.getByRef("ref").click(opts)', false],
        ["non-locator", "locator.count().click(opts)", false],
        ["ignored-timeout", "locator.isVisible(opts)", false],
        [
          "local-type",
          "interface Local {click(o: unknown): void} function use(loc: Local) {loc.click(opts)}",
          false,
        ],
        ["shadow-type", 'function use<Tab>(page: Tab) {page.locator("button").click(opts)}', false],
        ["shadow-value", 'function use(page) {page.getByRole("button").click(opts)}', false],
        [
          "unrelated-import",
          'function use(page: OtherPage) {page.locator("button").click(opts)}',
          false,
        ],
        [
          "ambiguous-type",
          'function use(page: Tab | OtherPage) {page.locator("button").click(opts)}',
          false,
        ],
        ["cyclic-value", 'const a = b; const b = a; b.locator("button").click(opts)', false],
        [
          "cyclic-type",
          'type A = B; type B = A; function use(page: A) {page.locator("button").click(opts)}',
          false,
        ],
      ] as const
    ).map(
      ([name, body, blocks]) =>
        [
          "ts",
          `locator-consumer-${name}`,
          'import type {Page as Tab, Locator, Browser} from "playwright-core"; import type * as PW from "playwright"; ' +
            'import type {Page as OtherPage} from "other"; async function run(page: Tab, locator: Locator, browser: Browser) { const opts = {timeout:5000}; ' +
            body +
            "}",
          blocks,
        ] as const,
    ),
    ["ts", "chain", "res.status(200).json({timeoutMs:5000})", false],
    ["ts", "chain-header", 'reply.status(200).header("x-test", "a").send({timeoutMs:5000})', false],
    [
      "ts",
      "chain-request",
      axiosImport + "res.status(200).json(axios.request({timeout:5000}))",
      true,
    ],
    ["sh", "curl-data", "curl --data '--timeout=30' https://example.test", false],
    ["sh", "curl-header", "curl -H '--timeout=30' https://example.test", false],
    ["sh", "curl-form", "curl --form '--timeout=30' https://example.test", false],
    ["sh", "curl-control", "curl --data 'payload' --max-time 30 https://example.test", true],
    ["sh", "curl-boolean", "curl -fsSL --max-time 30 https://example.test", true],
    ["sh", "curl-unknown", "tool --label '--timeout=30'", false],
    ["sh", "curl-inline", "curl --data='payload' --max-time 30 https://example.test", true],
    ["sh", "wget-control", "wget --quiet --read-timeout=30 https://example.test", true],
    ["sh", "path", "/usr/bin/timeout 30 curl example.test", true],
    ["sh", "wrapped", "env -- /usr/bin/timeout 30 curl example.test", true],
    ["sh", "quoted-separator", "grep -F '--' '--timeout=30' output.log", false],
    ["sh", "separator-operand", "grep -F -- '--timeout=30' output.log", false],
    ["sh", "before-options", "curl --max-time 60 -- example.test", true],
    ["sh", "wrapped-output", "env /usr/bin/printf '%s' '--timeout=30'", false],
    ["sh", "shell-operand", "sh -c 'echo ok' -- '--timeout=30'", false],
    [
      "ts",
      "http-json",
      "const saved = JSON.stringify({timeoutMs:5000});Response.json(JSON.parse(saved))",
      false,
    ],
    ["ts", "http-response", "new Response(JSON.parse(JSON.stringify({timeoutMs:5000})))", false],
    ["ts", "http-result", "res.json(structuredClone({timeoutMs:5000}))", false],
    [
      "ts",
      "http-both",
      axiosImport +
        "const options = JSON.parse(JSON.stringify({timeout:5000}));Response.json(options);axios.request(options);",
      true,
    ],
    ["ts", "http-nested", axiosImport + "Response.json(axios.request({timeout:5000}))", true],
    [
      "rs",
      "clone",
      rust + "tokio::time::timeout(Duration::from_secs(opts.clone().timeout), work);",
      true,
    ],
    [
      "rs",
      "borrow-clone",
      rust + "tokio::time::timeout(Duration::from_secs((&opts).clone().timeout), work);",
      true,
    ],
    [
      "rs",
      "read-copy",
      rust +
        "let next = opts.clone(); tokio::time::timeout(Duration::from_secs(next.timeout), work);",
      true,
    ],
    [
      "rs",
      "copy-set",
      rust +
        "let mut next = opts.clone(); next.timeout = configured; tokio::time::timeout(Duration::from_secs(next.timeout), work);",
      false,
    ],
    [
      "rs",
      "discard-copy",
      rust +
        "let mut next = opts.clone(); next.timeout = configured; tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "py",
      "module",
      "import requests\ntimeout = 30\ndef fetch():\n    requests.get(url, timeout=timeout)",
      true,
    ],
    [
      "py",
      "parameter",
      "import requests\ntimeout = 30\ndef fetch(timeout):\n    requests.get(url, timeout=timeout)",
      false,
    ],
    [
      "py",
      "module-shadow",
      "import requests\ntimeout = 30\ndef fetch():\n    timeout = cfg.timeout\n    requests.get(url, timeout=timeout)",
      false,
    ],
    [
      "py",
      "sibling",
      "import requests\ntimeout = 30\ndef local(timeout):\n    pass\ndef fetch():\n    requests.get(url, timeout=timeout)",
      true,
    ],
    [
      "py",
      "local-only",
      "import requests\ndef local():\n    timeout = 30\ndef fetch():\n    requests.get(url, timeout=timeout)",
      false,
    ],
    [
      "ts",
      "truthy",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(([,value]) => value)));",
      true,
    ],
    [
      "ts",
      "boolean",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(([,value]) => Boolean(value))));",
      true,
    ],
    [
      "ts",
      "negated",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(([,value]) => !value)));",
      false,
    ],
    [
      "ts",
      "positive",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(([,value]) => value > 0)));",
      true,
    ],
    [
      "ts",
      "boolean-entry",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(Boolean)));",
      true,
    ],
    [
      "ts",
      "negated-twice",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(([,value]) => !!value)));",
      true,
    ],
    [
      "ts",
      "bound-filter",
      axiosImport +
        "axios.request(Object.fromEntries(Object.entries({ timeout: 5000 }).filter(([,value]) => { return value; })));",
      true,
    ],
    [
      "rs",
      "checked",
      rust + "opts.validate()?; tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "rs",
      "inspect",
      rust + "opts.is_valid(); tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "rs",
      "headers",
      rust +
        "opts.set_headers(headers); tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "rs",
      "setter",
      rust +
        "opts.set_timeout(configured); tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      false,
    ],
    ["py", "named", "import requests\ntimeout = 30\nrequests.get(url, timeout=timeout)", true],
    [
      "py",
      "override",
      "import requests\ntimeout = 30\ntimeout = cfg.timeout\nrequests.get(url, timeout=timeout)",
      false,
    ],
    ["py", "unrelated", "timeout = 30\nlog(timeout=cfg.value)", false],
    [
      "kt",
      "named",
      "val timeout = 30\nkotlinx.coroutines.withTimeout<Response>(timeMillis = timeout) { work() }",
      true,
    ],
    [
      "swift",
      "named",
      "let timeoutInterval = 30\nFoundation.URLRequest(url: url, timeoutInterval: timeoutInterval)",
      true,
    ],
    ["sh", "shell", "sh -c 'curl --max-time 60 example.test'", true],
    ["sh", "shell-wrapper", "env bash -lc 'wget --read-timeout=31 example.test'", true],
    ["sh", "shell-log", "sh -c 'echo curl --max-time 10'", false],
    ["sh", "shell-printed", "printf '%s' 'sh -c curl --max-time 10'", false],
    [
      "rs",
      "borrow",
      rust + "tokio::time::timeout(Duration::from_secs((&mut opts).timeout), work);",
      true,
    ],
    [
      "rs",
      "borrow-field",
      rust +
        "inspect(&mut opts.headers); tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "ts",
      "diagnostics",
      "fetch('/diagnostics', {method:'POST',body:JSON.stringify({timeoutMs:5000})});",
      false,
    ],
    [
      "ts",
      "parsed-options",
      axiosImport + "const body=JSON.stringify({timeout:5000}); axios.request(JSON.parse(body));",
      true,
    ],
    [
      "ts",
      "parsed-copy",
      "const body = JSON.stringify({timeoutMs:5000}); const init=JSON.parse(body); client.send(init);",
      false,
    ],
    [
      "ts",
      "parsed-inline",
      axiosImport + "axios.post(url, payload, JSON.parse(JSON.stringify({timeout:5000})));",
      true,
    ],
    ["ts", "body", "fetch(url, { body: JSON.stringify({ timeoutMs: 5000 }) })", false],
    [
      "ts",
      "body-alias",
      "const body = JSON.stringify({ timeoutMs: 5000 }); const init = {body}; fetch(url, init);",
      false,
    ],
    [
      "ts",
      "body-overridden",
      "fetch(url, { body: JSON.stringify({ timeoutMs: 5000 }), body: configured })",
      false,
    ],
    ["ts", "printed", "console.log({body: JSON.stringify({ timeoutMs: 5000 })})", false],
    ["ts", "posted", "client.post(url, JSON.stringify({ timeoutMs: 5000 }))", false],
    [
      "rs",
      "optional",
      rust +
        "if let Some(timeout) = configured { opts.timeout = timeout; } tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "rs",
      "nested",
      rust +
        "if ready { if connected { opts.timeout = configured; } tokio::time::timeout(Duration::from_secs(opts.timeout), work); }",
      true,
    ],
    [
      "rs",
      "loop",
      rust +
        "while ready { opts.timeout = configured; } tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      true,
    ],
    [
      "rs",
      "always",
      rust +
        "{ opts.timeout = configured; } tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      false,
    ],
    [
      "rs",
      "inside",
      rust +
        "if ready { opts.timeout = configured; tokio::time::timeout(Duration::from_secs(opts.timeout), work); }",
      false,
    ],
    [
      "rs",
      "other",
      rust +
        "if ready { opts.timeout = configured; } else { tokio::time::timeout(Duration::from_secs(opts.timeout), work); }",
      true,
    ],
    [
      "rs",
      "match",
      rust +
        "match choice { Some(t) => { opts.timeout = t; }, None => tokio::time::timeout(Duration::from_secs(opts.timeout), work) }",
      true,
    ],
    ["sh", "usage", "printf '%s\\n' 'Usage: download --timeout=30'", false],
    ["sh", "printed", 'echo "curl --max-time 10"', false],
    ["sh", "comment", "true # example --timeout=34", false],
    ["sh", "argument", 'wget "--read-timeout=33" example.test', true],
    ["sh", "substitution", 'echo "$(curl --max-time=13 example.test)"', true],
    ["sh", "separator", 'echo "usage"; curl --max-time=12 example.test', true],
    ["sh", "variable", 'help="--timeout=22"', false],
  ] as const;
  const rows = cases.map(([language, name, source, blocks]) => {
    const file =
      language === "rs" ? `crates/example/src/${name}.rs` : `scripts/${name}.${language}`;
    write(file, source);
    return { prefix: file + ":", blocks };
  });
  const modes = [
    [["-lc"], true],
    [["--login", "-c"], true],
    [["--noprofile", "--norc", "-lc"], true],
    [["-lnc"], false],
    [["--login", "-n", "-c"], false],
  ] as const;
  const shellExamples = modes.flatMap(
    ([flags, blocks]) =>
      [
        ["SHELL " + JSON.stringify(["/bin/bash", ...flags]), null],
        ["RUN <<EXEC", null],
        ["#!/bin/sh", null],
        ["curl --max-time=30 example.test", blocks],
        ["EXEC", null],
      ] as const,
  );
  const dockerfile = [
    ['LABEL org.opencontainers.image.description="Example: curl --max-time=30"', false],
    ['RUN echo "Example: curl --max-time=30"', false],
    ["RUN curl --max-time=30 example.test", true],
    ["RUN true && \\", null],
    ["  curl --max-time=30 example.test", true],
    ["HEALTHCHECK CMD wget --read-timeout=30 example.test", true],
    ['ENTRYPOINT ["curl", "--max-time=30", "example.test"]', true],
    ['ENTRYPOINT ["curl", \\', null],
    ['  "--max-time=30", "example.test"]', true],
    ['CMD ["wget", \\', null],
    ['  "--read-timeout=30", "example.test"]', true],
    ["RUN cat <<'HELP' > /help", null],
    ["RUN curl --max-time=30 example.test", false],
    ["HELP", null],
    ["RUN curl --max-time=30 example.test", true],
    ['COPY <<-"FIRST" <<SECOND /help/', null],
    ["RUN curl --max-time=30 example.test", false],
    ["\tFIRST", null],
    ["RUN curl --max-time=30 example.test", false],
    ["example \\", null],
    ["SECOND", null],
    ["RUN curl --max-time=30 example.test", true],
    ["ADD <<TEXT /help", null],
    ["RUN curl --max-time=30 example.test", false],
    ["TEXT", null],
    ["RUN curl --max-time=30 example.test", true],
    ["RUN <<'SCRIPT'", null],
    ["curl --max-time=30 example.test", true],
    ['echo "curl --max-time=30"', false],
    ["SCRIPT", null],
    ["RUN <<-SH bash", null],
    ["\twget --read-timeout=30 example.test", true],
    ["\tSH", null],
    ["RUN /bin/sh <<BLOCK", null],
    ["curl --max-time=30 example.test", true],
    ["BLOCK", null],
    ["RUN <<PYTHON", null],
    ["#!/usr/bin/env python3", null],
    ['print("curl --max-time=30")', false],
    ["PYTHON", null],
    ["COPY <<NOTE /help", null],
    ["curl --max-time=30 example.test", false],
    ["NOTE", null],
    ["RUN <<-NOTE", null],
    ["\t#!/bin/cat", null],
    ["\tcurl --max-time=30 example.test", false],
    ["\tNOTE", null],
    ["RUN <<-NOTE", null],
    ["\t#!/bin/sh", null],
    ["\tcurl --max-time=30 example.test", true],
    ["\tNOTE", null],
    ['SHELL ["ruby", "-e"]', null],
    ["RUN <<NOTE", null],
    ["=begin", null],
    ["curl --max-time=30 example.test", false],
    ["=end", null],
    ["NOTE", null],
    ['SHELL ["/bin/sh", "-c"]', null],
    ["RUN <<NOTE", null],
    ["curl --max-time=30 example.test", true],
    ["NOTE", null],
    ["FROM ruby AS messages", null],
    ['SHELL ["ruby", "-e"]', null],
    ["FROM messages AS child", null],
    ["RUN <<DATA", null],
    ["=begin", null],
    ["curl --max-time=30 example.test", false],
    ["=end", null],
    ["DATA", null],
    ["FROM alpine", null],
    ['SHELL ["/bin/ash", "-c"]', null],
    ["RUN <<DATA", null],
    ["curl --max-time=30 example.test", true],
    ["DATA", null],
    ['SHELL ["/bin/bash", "-n", "-c"]', null],
    ["RUN <<DATA", null],
    ["curl --max-time=30 example.test", false],
    ["DATA", null],
    ["RUN <<EXEC", null],
    ["#!/usr/bin/env -S bash -e", null],
    ["curl --max-time=30 example.test", false],
    ["EXEC", null],
    ['SHELL ["/bin/bash", "-o", "pipefail", "-c"]', null],
    ["RUN <<SCRIPT", null],
    ["curl --max-time=30 example.test", true],
    ["SCRIPT", null],
    ['SHELL ["/bin/bash", "-euo", "pipefail", "-c"]', null],
    ["RUN <<SCRIPT", null],
    ["curl --max-time=30 example.test", true],
    ["SCRIPT", null],
    ['SHELL ["/bin/bash", "-o", "noexec", "-c"]', null],
    ["RUN <<SCRIPT", null],
    ["curl --max-time=30 example.test", false],
    ["SCRIPT", null],
    ['SHELL ["/bin/sh", "-c"]', null],
    ["RUN <<EXEC", null],
    ["#!/usr/bin/env -S bash -e", null],
    ["curl --max-time=30 example.test", true],
    ["EXEC", null],
    ["RUN bash -t <<'SCRIPT'", null],
    [":", null],
    ["curl --max-time=30 example.test", false],
    ["SCRIPT", null],
    ["RUN <<'SCRIPT' bash -Eeuo pipefail", null],
    ["curl --max-time=30 example.test", true],
    ["SCRIPT", null],
    ["RUN <<'SCRIPT' bash -r", null],
    ["/usr/bin/curl --max-time=30 example.test || true", false],
    ["command /usr/bin/curl --max-time=30 example.test || true", false],
    ["command -p curl --max-time=30 example.test || true", false],
    ["command -v curl --max-time=30 example.test", false],
    ["command -- curl --max-time=30 example.test", true],
    ["exec curl --max-time=30 example.test || true", false],
    ["curl --max-time=30 example.test", true],
    ["SCRIPT", null],
    ['SHELL ["/bin/bash", "-rc"]', null],
    ["RUN <<SCRIPT", null],
    ["#!/bin/sh", null],
    ["curl --max-time=30 example.test", false],
    ["SCRIPT", null],
    ...shellExamples,
  ] as const;
  write("Dockerfile", dockerfile.map(([line]) => line).join("\n"));
  rows.push(...dockerfile.map(([, blocks], i) => ({ prefix: `Dockerfile:${i + 1} `, blocks })));
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  for (const { prefix, blocks } of rows) {
    const hits = (messages: string[]) => messages.filter((message) => message.startsWith(prefix));
    if (Array.isArray(blocks)) {
      expect.soft(hits(findings), prefix).toEqual(blocks.map((hit) => prefix + hit));
    } else {
      expect.soft(hits(findings), prefix).toHaveLength(blocks ? 1 : 0);
    }
    expect.soft(hits(warnings), prefix).toHaveLength(blocks === false ? 1 : 0);
  }
});

it("selects the proven options argument of an overloaded Node request", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const options = "flag ? { timeout: 5000 } : { timeout: 10000 }";
  const stop = "() => req.destroy()";
  const cases = [
    ["", `request(${options}, imported)`, stop, [5000, 10000], []],
    [
      "const chosen = flag ? { timeout: 5111 } : { timeout: 5222 }; const alias = chosen;",
      "request(alias, imported)",
      stop,
      [5111, 5222],
      [],
    ],
    [
      "const chosen = flag ? new URL(url) : { timeout: 5333 }; const alias = chosen;",
      "request(alias, imported)",
      stop,
      [5333],
      [],
    ],
    [
      "const chosen = flag ? Object.freeze({ ...input, timeout: 5100 }) : structuredClone({ timeout: 5200 }); const alias = chosen;",
      "https.get(alias satisfies Options, onResponse)",
      stop,
      [5100, 5200],
      [],
    ],
    [
      "",
      'http.get(flag ? Object.fromEntries([["timeout", 5300]]) : JSON.parse(JSON.stringify({ timeout: 5400 })), onResponse)',
      stop,
      [5300, 5400],
      [],
    ],
    [
      "const candidate = flag ? null : { timeout: 5500 };",
      "https.request(candidate ?? { timeout: 5600 }, onResponse)",
      stop,
      [5500, 5600],
      [],
    ],
    ["", `request(new URL(url), ${options}, imported)`, stop, [5000, 10000], []],
    ["", "request({ timeout: 5340 }, () => {}, ignored)", stop, [5340], []],
    ["", `request("http://example.test", ${options})`, stop, [5000, 10000], []],
    ["", 'request("http://example.test", flag ? { timeout: 5100 } : undefined)', stop, [5100], []],
    [
      "",
      'https.get("https://example.test", flag ? { timeout: 5100 } : undefined)',
      "notify",
      [],
      [5100],
    ],
    ["", "request(flag ? new URL(url) : { timeout: 5700 }, imported)", stop, [5700], []],
    ...["imported", "onResponse", "() => {}", "receive"].map(
      (callback) =>
        [
          "function receive() {} const endpoint = flag ? 'http://example.test' : { timeout: 5350 }; const alias = endpoint;",
          `request(alias, ${callback})`,
          stop,
          [5350],
          [],
        ] as const,
    ),
    [
      "",
      'request(flag ? "http://example.test" : { timeout: 5360 }, imported)',
      "notify",
      [],
      [5360],
    ],
    ["", 'request(false ? { timeout: 5370 } : "http://example.test", imported)', stop, [], []],
    [
      "",
      'request(flag ? "http://example.test" : { timeout: 5380 }, {timeout: 5390})',
      stop,
      [5390],
      [5380],
    ],
    [
      "",
      'request(flag ? "http://example.test" : {timeout: 5410}, other ? () => {} : {timeout: 5420})',
      stop,
      [5410, 5420],
      [],
    ],
    ["", "request(flag ? { timeout: 5800 } : input, onResponse)", stop, [], [5800]],
    [
      "",
      'request(Object.freeze(flag ? { timeout: 5900 } : "http://example.test"), imported)',
      stop,
      [5900],
      [],
    ],
    ["", "request(flag ? { timeout: 6000, ...input } : {}, onResponse)", stop, [], [6000]],
    ["", `request(${options}, onResponse)`, "notify", [], [5000, 10000]],
    [
      "onResponse.timeout = 6100;",
      `request(${options}, onResponse).end(JSON.stringify({ timeout: 6200 }))`,
      stop,
      [5000, 10000],
      [6100, 6200],
    ],
    ["onResponse.timeout = 6300;", "https.get(new URL(url), onResponse)", stop, [], [6300]],
  ] as const;
  const file = "src/overloads.ts";
  write(
    file,
    [
      'import http, { request } from "node:http"; import https from "node:https"; import { onResponse as imported } from "./callbacks.js";',
      ...cases.map(
        ([setup, call, listener], i) =>
          `function run${i}(onResponse, input) { ${setup} const req = ${call}; req.once("timeout", ${listener}); }`,
      ),
    ].join("\n"),
  );
  const advisories: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    advisories.push(message),
  );
  const expected = (column: 3 | 4) =>
    cases.flatMap((row, i) => row[column].map((ms) => `${file}:${i + 2} fixed timeout: ${ms}`));
  expect.soft(findings).toEqual(expected(3));
  expect(advisories).toEqual(expected(4));
});

it("only blocks final timeout options after ordered spreads", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const afterFixed = (spread: string) => `axios.get(url, { timeout: 5000, ...(${spread}) });`;
  const outer = "timeout: 5000";
  const inner = "timeout: 7000";
  const cases = [
    [
      "function required(overrides: { timeout: number }) { axios.get(url, { timeout: 5000, ...overrides }); }",
      [],
      ["timeout: 5000"],
    ],
    [
      "function optional(overrides: { timeout?: number }) { axios.get(url, { timeout: 5100, ...overrides }); }",
      [],
      ["timeout: 5100"],
    ],
    ["axios.get(url, { timeout: 5200, ...loadOptions() });", [], ["timeout: 5200"]],
    [
      "const defaults = { timeout: 5300 }; axios.get(url, { ...defaults, ...Object.freeze({ ...input }) });",
      [],
      ["timeout: 5300"],
    ],
    [
      "axios.get(url, { timeout: 5400, ...(flag ? { timeout: configured } : {}) });",
      [],
      ["timeout: 5400"],
    ],
    ['axios.get(url, Object.fromEntries([["timeout", 5500], ...entries]));', [], ["timeout: 5500"]],
    ["axios.get(url, { timeout: 5600, ...{ timeout: configured } });", [], ["timeout: 5600"]],
    ["axios.get(url, { ...input, timeout: 5700 });", ["timeout: 5700"], []],
    ["axios.get(url, { timeout: 5800, ...{ headers } });", ["timeout: 5800"], []],
    [
      'axios.get(url, { timeout: 5900, ...Object.fromEntries(entries.filter(([k]) => k !== "timeout")) });',
      ["timeout: 5900"],
      [],
    ],
    [
      "new GatewayClient({ requestTimeoutMs: 6000, connectChallengeTimeoutMs: 6100, ...input, preauthHandshakeTimeoutMs: 6200 });",
      ["preauthHandshakeTimeoutMs: 6200"],
      ["requestTimeoutMs: 6000", "connectChallengeTimeoutMs: 6100"],
    ],
    ["axios.get(url, { timeout: 6300, ...{ [key]: value } });", [], ["timeout: 6300"]],
    ['axios.get(url, { timeout: 6400, ...{ ["headers"]: value } });', ["timeout: 6400"], []],
    [
      "const assigned = {}; assigned.timeout = 6500; axios.get(url, { ...assigned, ...input });",
      [],
      ["timeout: 6500"],
    ],
    [
      `axios.get(url, { timeout: 6600, ...JSON.parse('{"timeout":9600}') });`,
      [],
      ["timeout: 6600"],
    ],
    [
      "axios.get(url, { timeout: 6700, ...JSON.parse(JSON.stringify({ timeout: configured }, [field])) });",
      [],
      ["timeout: 6700"],
    ],
    [
      'axios.get(url, { timeout: 6800, ...Object.fromEntries([["headers", headers]].filter(keep)) });',
      ["timeout: 6800"],
      [],
    ],
    [afterFixed("(useAuth && { headers }) || {}"), [outer], []],
    [afterFixed("(useAuth && overrides) || {}"), [], [outer]],
    [afterFixed("((useAuth && overrides) || {}) ?? { timeout: 7000 }"), [], [outer]],
    [afterFixed("(overrides ?? {}) ?? { timeout: 7000 }"), [], [outer]],
    [afterFixed("(overrides && { headers }) ?? { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("(overrides && { headers }) || { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("(useAuth ? { timeout: 7000 } : overrides) && { headers }"), [outer], []],
    [afterFixed("(useAuth ? null : { headers }) ?? { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("(useAuth ? { headers } : null) || { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("(useAuth || {}) ? { headers } : { timeout: 7000 }"), [outer], []],
    [afterFixed("(useAuth ?? false) ? { headers } : { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("0 ?? overrides"), [outer], []],
    [afterFixed("false ?? overrides"), [outer], []],
    [afterFixed('"" ?? overrides'), [outer], []],
    [afterFixed("(useAuth ? token !== undefined : !nested) ?? overrides"), [outer], []],
    [afterFixed("overrides ?? {}"), [], [outer]],
    [afterFixed("Object.fromEntries([]) || { timeout: 7000 }"), [outer], []],
    [
      "const selected = useAuth ? { headers } : {}; axios.get(url, { timeout: 5000, ...(selected || { timeout: 7000 }) });",
      [outer],
      [],
    ],
    [
      "const amended = {}; amended.timeout = 7000; axios.get(url, { timeout: 5000, ...(amended ?? {}) });",
      [inner],
      [outer],
    ],
    [afterFixed("token !== undefined && { headers }"), [outer], []],
    [afterFixed("flag && { timeout: configured }"), [], [outer]],
    [afterFixed("flag && overrides"), [], [outer]],
    [afterFixed("overrides || { headers }"), [], [outer]],
    [afterFixed("flag && { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("flag ? overrides : { headers }"), [], [outer]],
    [afterFixed("flag ? token !== undefined : nested && { headers }"), [outer], []],
    [afterFixed("flag && (nested ? { headers } : { timeout: configured })"), [], [outer]],
    [afterFixed("flag ? typeof token : !nested"), [outer], []],
    [afterFixed("false && { timeout: 7000 }"), [outer], []],
    [afterFixed("true && { timeout: 7000 }"), [inner], [outer]],
    [afterFixed("0 ? { timeout: 7000 } : { headers }"), [outer], []],
    [afterFixed('"" && overrides'), [outer], []],
    [afterFixed("null && overrides"), [outer], []],
    [afterFixed("true ? { headers } : { timeout: 7000 }"), [outer], []],
    [afterFixed("!true && { timeout: 7000 }"), [outer], []],
    [afterFixed("false && flag && { timeout: 7000 }"), [outer], []],
    ["axios.get(url, { ...(flag && { timeout: 7000 }), timeout: 5000 });", [outer], [inner]],
    [
      'axios.get(url, { timeout: 5000, ...Object.fromEntries(flag && [["timeout", 7000]]) });',
      [],
      [outer],
    ],
    ["axios.get(url, { timeout: 5000, ...JSON.parse(flag && payload) });", [], [outer]],
    [
      "new GatewayClient({ requestTimeoutMs: 6000, connectChallengeTimeoutMs: 6100, ...(flag && { connectChallengeTimeoutMs: configured }) });",
      ["requestTimeoutMs: 6000"],
      ["connectChallengeTimeoutMs: 6100"],
    ],
    ["axios.get(url, { ...(requestOptions ?? { timeout: 7000 }) });", [], [inner]],
    [afterFixed("overrides || { timeout: 7000 }"), [], [outer, inner]],
    [afterFixed("flag ? { timeout: 7000 } : { timeout: configured }"), [inner], [outer]],
    ["axios.get(url, fast ? {timeout: 5000} : {timeout: configuredMs});", [outer], []],
    [
      "const opts = fast ? {timeout: configuredMs} : {timeout: 5000}; axios.get(url, opts);",
      [outer],
      [],
    ],
    [
      "const duration = fast ? 5000 : configuredMs; axios.get(url, {timeout: duration});",
      [outer],
      [],
    ],
    ["axios.get(url, {timeout: fast ? configuredMs : 5000});", [outer], []],
    [
      "const choice = fast ? {requestTimeoutMs: 6000} : {requestTimeoutMs: configured}; new GatewayClient({...choice});",
      ["requestTimeoutMs: 6000"],
      [],
    ],
    ["axios.get(url, {timeout: cfg.fast ? 5000 : cfg.timeout});", [outer], []],
    [
      "const picked = cfg.timeout; axios.get(url, {timeout: cfg.timeout != null ? picked : 5000});",
      [],
      [outer],
    ],
    ["axios.get(url, {timeout: false ? 5000 : configuredMs});", [], []],
    [
      "axios.get(url, configuredMs != null ? {timeout: configuredMs} : {timeout: 5000});",
      [],
      [outer],
    ],
    ["axios.get(url, {timeout: configuredMs != null ? configuredMs : 5000});", [], [outer]],
    [
      "axios.get(url, { ...(userOpts ?? (fast ? {timeout: 5000} : {timeout: configuredMs})) });",
      [],
      [outer],
    ],
    [
      "axios.get(url, { ...(fast ? {timeout: 5000} : {timeout: configuredMs}), ...userOpts });",
      [],
      [outer],
    ],
    ["axios.get(url, fast ? {timeout: 5000, ...userOpts} : {timeout: 7000});", [inner], [outer]],
    [
      "const selectedOptions = {}; selectedOptions.timeout = configured; axios.get(url, { ...(flag ? selectedOptions : { timeout: 7000 }) });",
      [inner],
      [],
    ],
    ["axios.get(url, { ...overrides, ...(flag && { timeout: 7000 }) });", [], [inner]],
    ["axios.get(url, { ...(overrides ?? { timeout: 7000 }), timeout: 5000 });", [outer], [inner]],
    [
      afterFixed("flag ? { ...overrides, timeout: 7100 } : { timeout: 7000 }"),
      ["timeout: 7100", inner],
      [outer],
    ],
    [
      "new GatewayClient({ ...(flag ? { requestTimeoutMs: configured } : { requestTimeoutMs: 6000, connectChallengeTimeoutMs: 6100 }) });",
      ["requestTimeoutMs: 6000", "connectChallengeTimeoutMs: 6100"],
      [],
    ],
    [afterFixed("flag ? { timeout: 0 } : {}"), [outer], []],
    [afterFixed("flag && { timeout: undefined }"), [outer], []],
    [
      "const patch = {}; if (flag) { patch.timeout = 0; } axios.get(url, { timeout: 5000, ...patch });",
      [outer],
      [],
    ],
    [afterFixed("flag ? { timeout: null } : nested && { timeout: -1 }"), [outer], []],
    [afterFixed("flag ? { timeout: 0 } : { timeout: 0 }"), [], [outer]],
    [afterFixed("flag ? { timeout: 0 } : { timeout: 7000 }"), [inner], [outer]],
    [
      "axios.get(url, { timeout: 5000, ...(flag && { timeout: 7000 }), ...(nested && { timeout: 0 }) });",
      [inner],
      [outer],
    ],
    [
      "axios.get(url, { timeout: 5000, ...(flag && { timeout: 0 }), ...(nested && { timeout: configured }) });",
      [],
      [outer],
    ],
    [
      "axios.get(url, { timeout: 5000, ...(flag ? { timeout: 7100 } : { timeout: 7000 }), ...(nested && { timeout: 0 }) });",
      ["timeout: 7100", inner],
      [outer],
    ],
    [
      "const baseOptions = {}; baseOptions.timeout = 5000; axios.get(url, { ...baseOptions, ...(flag && { timeout: 0 }) });",
      [outer],
      [],
    ],
    [
      "new GatewayClient({ requestTimeoutMs: 6000, connectChallengeTimeoutMs: 6100, ...(flag && { requestTimeoutMs: 0, connectChallengeTimeoutMs: configured }) });",
      ["requestTimeoutMs: 6000"],
      ["connectChallengeTimeoutMs: 6100"],
    ],
  ] as const;
  const file = "src/ordered.ts";
  write(
    file,
    [
      'import axios from "axios"; import {GatewayClient} from "openclaw/plugin-sdk/gateway-runtime";',
      ...cases.map(([source]) => source),
    ].join("\n"),
  );
  const advisories: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    advisories.push(message),
  );
  const expected = (column: 1 | 2) =>
    cases.flatMap((row, i) => row[column].map((key) => file + ":" + (i + 2) + " fixed " + key));
  expect.soft(findings).toEqual(expected(1));
  expect(advisories).toEqual(expected(2));
});

it("blocks the final Axios timeout after filtering entry values", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const entries = (value: string) => `Object.entries({ timeout: ${value} })`;
  const cases = [
    [entries("0"), "v > 0", [5000], []],
    [entries("0"), "v >= 0", [], [5000]],
    [entries("7777"), "v > 0", [7777], [5000]],
    [entries("configured"), "v > 0", [], [5000]],
    [entries("false"), "Boolean(v)", [5000], []],
    [entries("false"), "v != null", [], [5000]],
    [entries("null"), "v !== undefined", [], [5000]],
    [entries("null"), "v != undefined", [5000], []],
    [entries("undefined"), "!!v", [5000], []],
    [entries('"0"'), "v != 0", [5000], []],
    [entries('"0"'), "v !== 0", [], [5000]],
    [entries('"1"'), 'typeof v === "number" && v > 0', [5000], []],
    [entries("7777"), 'typeof v === "number"', [7777], [5000]],
    [entries("7777"), "custom(v)", [], [5000, 7777]],
    ['[["timeout", 7777], ["timeout", 0]]', "v > 0", [7777], [5000]],
    ["Object.entries({ ...{ timeout: 7777 }, timeout: 0 })", "v > 0", [5000], [7777]],
  ] as const;
  const file = "src/filtered.ts";
  write(
    file,
    [
      'import axios from "axios";',
      ...cases.map(
        ([input, predicate]) =>
          `axios.get(url, { timeout: 5000, ...Object.fromEntries(${input}.filter(([, v]) => ${predicate})) });`,
      ),
    ].join("\n"),
  );
  const advisories: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    advisories.push(message),
  );
  const expected = (column: 2 | 3) =>
    cases.flatMap((row, i) => row[column].map((ms) => `${file}:${i + 2} fixed timeout: ${ms}`));
  expect.soft(findings).toEqual(expected(2));
  expect(advisories).toEqual(expected(3));
});

it("rejects new fixed runtime deadlines but permits defaults, delays and existing debt", async () => {
  const { root, write: writeFixture, git } = timeoutFixture();
  const write = (file: string, source: string) => {
    if (!file.endsWith(".ts")) {
      return writeFixture(file, source);
    }
    const gateway = "./" + relative(dirname(file), "src/gateway/call.js");
    return writeFixture(
      file,
      source + `\nimport {callGateway as request} from "${gateway}"; import axios from "axios";`,
    );
  };
  const old = "request({ timeoutMs: 20 });\n";
  write("src/client.ts", old);
  write("src/reused.ts", "const defaults = { timeoutMs: 2100 }; Object.keys(defaults);");
  git("add", ".");
  git("commit", "-m", "base");
  write("src/client.ts", old + "request({ timeoutMs: 20 });");
  write(
    "extensions/example/index.ts",
    "const LIMIT = 5 * 1_000;\nAbortSignal.timeout(\n LIMIT\n);\nfetch(url, {signal: AbortSignal.timeout(LIMIT)});",
  );
  write(
    "packages/example/src/request.ts",
    "const controller = new AbortController(); setTimeout(() => controller.abort(), 9000);",
  );
  write(
    "packages/example/src/connected.ts",
    "const controller = new AbortController(); setTimeout(() => controller.abort(), 9000); fetch(url, {signal:controller.signal});",
  );
  write("ui/src/request.ts", "request({ timeoutMs: 3000 });");
  write("src/client.test.ts", "AbortSignal.timeout(1000);");
  write(
    "src/preference.ts",
    "const timeoutMs = 1000; function requestFromUser(timeoutMs: number) { request({ timeoutMs }); }",
  );
  write(
    "src/destructured.ts",
    "const deadline = 1000; function send({deadline}) { return AbortSignal.timeout(deadline); }",
  );
  git("add", ".");
  write("src/client.ts", old + "request({ timeoutMs: cfg.timeoutMs ?? 20 });");
  write(
    "extensions/example/index.ts",
    "const DEFAULT = 5000; AbortSignal.timeout(options.timeoutMs ?? DEFAULT);",
  );
  write(
    "packages/example/src/request.ts",
    'setTimeout(() => refresh("abort"), 9000); // AbortSignal.timeout(30)',
  );
  write("packages/example/src/connected.ts", "");
  write("ui/src/request.ts", "request({ timeoutMs: configured, timeout: 0 });");
  const stagedAdvice: string[] = [];
  expect(
    await findNewFixedTimeouts(root, ["--staged"], (message) => stagedAdvice.push(message)),
  ).toEqual([
    "extensions/example/index.ts:5 fixed AbortSignal.timeout: 5 * 1000",
    "packages/example/src/connected.ts:1 fixed setTimeout: 9000",
    "src/client.ts:2 fixed timeoutMs: 20",
    "ui/src/request.ts:1 fixed timeoutMs: 3000",
  ]);
  expect(stagedAdvice).toEqual([
    "extensions/example/index.ts:3 fixed AbortSignal.timeout: 5 * 1000",
    "packages/example/src/request.ts:1 fixed setTimeout: 9000",
  ]);
  expect(await findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
  write(
    "src/configurable.ts",
    [
      "const defaults = { timeoutMs: 1000 };",
      "Object.keys(defaults);",
      "console.table(Object.entries(defaults));",
      "const entries = Object.entries(defaults); console.table(entries);",
      "console.log(Object.values(defaults));",
      "new Map(Object.entries(defaults));",
      'Reflect.has(defaults, "timeoutMs");',
      'Object.prototype.hasOwnProperty.call(defaults, "timeoutMs");',
      "request({ timeoutMs: options.timeoutMs ?? defaults.timeoutMs });",
    ].join("\n"),
  );
  const advice: string[] = [];
  expect(
    await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) => advice.push(message)),
  ).toEqual([]);
  expect(advice).toEqual(["src/configurable.ts:1 fixed timeoutMs: 1000"]);
  write(
    "src/browser.ts",
    [
      'import type { Page } from "playwright"; async function run(page: Page) { await page.goto(url, { timeout: 9000 });',
      'page.getByRole("button").click({ timeout: 5000 });',
      'const button = page.getByRole("button");',
      "button.click({ timeout: 5000 });",
      "button.innerText({ timeout: 6000 }); }",
    ].join("\n"),
  );
  write(
    "src/sdk.ts",
    'import {execa} from "execa"; import OpenAI from "openai"; execa("git", ["status"], { timeout: 5000 }); new OpenAI({ timeout: 30_000 });',
  );
  write("src/entries.ts", "request(Object.fromEntries(Object.entries({ timeoutMs: 2400 })));");
  write(
    "src/remapped.ts",
    "request(Object.fromEntries(Object.entries({ timeoutMs: 2450 }).map(([key]) => [key, configured])));",
  );
  write(
    "src/filtered.ts",
    "const entries = Object.entries({ timeoutMs: 2600, headers }).filter(([, value]) => value !== undefined); request(Object.fromEntries(entries));",
  );
  write(
    "src/roundtrip.ts",
    "const entries = Object.entries({ timeoutMs: 2500 }); request(Object.fromEntries(entries));",
  );
  write(
    "src/removed.ts",
    [
      'const without = Object.fromEntries(Object.entries({ timeoutMs: 2700, headers }).filter(([key]) => key !== "timeoutMs"));',
      "request(without);",
      "request({ timeoutMs: 2800, ...without });",
    ].join("\n"),
  );
  write(
    "src/unknown-filter.ts",
    [
      'request(Object.fromEntries(Object.entries({ timeoutMs: 2500, headers }).filter(([key]) => { return key !== "timeoutMs"; })));',
      "request(Object.fromEntries(Object.entries({ timeoutMs: 2550, headers }).filter(shouldSend)));",
      "request(Object.fromEntries(Object.entries({ timeoutMs: 2650, headers }).filter(([, value]) => value === null)));",
      "{ const undefined = 2750; request(Object.fromEntries(Object.entries({ timeoutMs: 2750 }).filter(([, value]) => value !== undefined))); }",
      'request(Object.fromEntries(Object.entries({ timeoutMs: 2800 }).filter(([key]) => { inspect(key); return key === "timeoutMs"; })));',
    ].join("\n"),
  );
  write(
    "src/kept.ts",
    [
      'request(Object.fromEntries(Object.entries({ timeoutMs: 2900, headers }).filter(([key]) => key !== "headers")));',
      'request(Object.fromEntries(Object.entries({ timeoutMs: 3100, headers }).filter(([key]) => key === "timeoutMs")));',
      'request(Object.fromEntries(Object.entries({ timeoutMs: 3200, headers }).filter(([key]) => key === "headers")));',
      "const entries = Object.entries({ timeoutMs: 4100 }).filter(([, value]) => { return value !== undefined; }); request(Object.fromEntries(entries));",
      'request({ timeoutMs: 4200, ...Object.fromEntries(Object.entries({ timeoutMs: 4300 }).filter(([key]) => { return key === "timeoutMs"; })) });',
      'request(Object.fromEntries(Object.entries({ timeoutMs: 4400 }).filter(function ([key]) { return key !== "headers"; })));',
    ].join("\n"),
  );
  write("src/array.ts", "request({ timeoutMs: 3300, ...Object.values({ timeoutMs: 3400 }) });");
  write(
    "src/partial.ts",
    [
      "request({ timeoutMs: 3500, ...Object.fromEntries(Object.entries({ timeoutMs: cfg.timeoutMs }).filter(([,value]) => value !== undefined)) });",
      "request(Object.fromEntries(Object.entries({ timeoutMs: 3600, headers }).filter(([,value]) => value !== undefined && value !== null)));",
    ].join("\n"),
  );
  write(
    "src/tuples.ts",
    [
      'request(Object.fromEntries([...Object.entries({ timeoutMs: 3700 }), ["headers", headers]]));',
      'request(Object.fromEntries([...Object.entries({ timeoutMs: 3800 }), ["timeoutMs", configured]]));',
      'request(Object.fromEntries([["timeoutMs", 3900]]));',
    ].join("\n"),
  );
  write(
    "src/axios.ts",
    "axios.create({ timeout: 5000 });\naxios.create({ timeout: 5000 }).get(url);",
  );
  write("src/report.ts", "JSON.stringify({ timeoutMs: 5000 });");
  write(
    "src/allowlist.ts",
    [
      'const fields = ["timeoutMs"] as const; request(JSON.parse(JSON.stringify({ timeoutMs: 5000 }, fields)));',
      "const alias = fields; const again = alias; request(JSON.parse(JSON.stringify({ timeoutMs: 5100, timeout: 5200 }, again)));",
      "JSON.stringify({ timeoutMs: 5300 }, again);",
      'const ambiguous = ["timeoutMs"]; function send(ambiguous) { request(JSON.parse(JSON.stringify({ timeoutMs: 5400 }, ambiguous))); }',
      "function cycle() { const a = b, b = a; request(JSON.parse(JSON.stringify({ timeoutMs: 5500 }, a))); }",
      'const changed = ["timeoutMs"]; const writable = changed; writable.pop(); request(JSON.parse(JSON.stringify({ timeoutMs: 5600 }, changed)));',
      'const throughObject = ["timeoutMs"]; const box = { throughObject }; box.throughObject.pop(); request(JSON.parse(JSON.stringify({ timeoutMs: 5700 }, throughObject)));',
    ].join("\n"),
  );
  write(
    "src/cloned.ts",
    [
      "structuredClone({ timeoutMs: 5000 });",
      "const options = structuredClone({ timeoutMs: 5100 }); request(options);",
      'import OpenAI from "openai"; new OpenAI(structuredClone({ timeout: 5200 }));',
      "request({ ...structuredClone({ timeoutMs: 5300 }), timeoutMs: configured });",
      "function send(structuredClone) { structuredClone({ timeoutMs: 5400 }); }",
    ].join("\n"),
  );
  write(
    "src/gateway/server-methods/example.ts",
    [
      "function reply({ respond, client }) {",
      "  respond(true, { timeoutMs: 5000 });",
      "  respond(true, request({ timeoutMs: 5100 }));",
      "  client.respond(true, { timeoutMs: 5200 });",
      "}",
    ].join("\n"),
  );
  write(
    "src/serialized.ts",
    [
      "axios.get(url, JSON.parse(JSON.stringify({ timeout: 5000 })));",
      "const saved = JSON.stringify({ timeout: 5100 }, undefined, 2); axios.get(url, JSON.parse(saved, undefined));",
      'axios.get(url, JSON.parse(JSON.stringify({ timeout: 5200 }, ["headers"])));',
      'axios.get(url, JSON.parse(JSON.stringify({ timeout: 5300 }), (key, value) => key === "timeout" ? undefined : value));',
      'function send(undefined = ["headers"]) { axios.get(url, JSON.parse(JSON.stringify({ timeout: 5400 }, undefined))); }',
      '{ const undefined = (key, value) => key === "timeout" ? 0 : value; axios.get(url, JSON.parse(JSON.stringify({ timeout: 5500 }), undefined)); }',
      "function encode(JSON) { JSON.stringify({ timeout: 5600 }); }",
      'request(JSON.parse(JSON.stringify({ timeoutMs: 5000 }, ["timeoutMs"])));',
      'const savedOptions = JSON.stringify({ timeout: 5700, timeoutMs: 5800 }, ["headers", "timeout"]);',
      "axios.get(url, { timeout: 5900, ...JSON.parse(savedOptions) });",
      "request({ timeoutMs: 6000, ...JSON.parse(JSON.stringify({ timeoutMs: 6100 }, replacer)) });",
      'const shared = { timeoutMs: 6200 }; request({ ...shared, ...JSON.parse(JSON.stringify(shared, ["headers"])) });',
      'request({ timeoutMs: 6300, ...JSON.parse(JSON.stringify({ timeoutMs: cfg.timeoutMs }, ["timeoutMs"])) });',
    ].join("\n"),
  );
  write(
    "src/json-spread.ts",
    [
      "request({ timeoutMs: 5000, ...JSON.parse(JSON.stringify({ timeoutMs: undefined })) });",
      "{ const undefined = 42; request({ timeoutMs: 5100, ...JSON.parse(JSON.stringify({ timeoutMs: undefined })) }); }",
      "request({ timeoutMs: 5200, ...JSON.parse(JSON.stringify({ timeoutMs: null }, undefined)) });",
    ].join("\n"),
  );
  write("src/consumed.ts", "const opts = { timeoutMs: 1800 }; inspect(opts); request(opts);");
  write(
    "src/constructor.ts",
    'import {GatewayClient} from "openclaw/plugin-sdk/gateway-runtime"; new GatewayClient({ requestTimeoutMs: 1900 });',
  );
  write(
    "src/overridden.ts",
    "const defaults = { timeoutMs: 1000 }; request({ ...defaults, timeoutMs: cfg.timeoutMs ?? defaults.timeoutMs });",
  );
  write(
    "src/shared-override.ts",
    "const configured = { timeoutMs: cfg.timeoutMs }; request(flag ? configured : { timeoutMs: 1000, ...configured });",
  );
  write("src/reused.ts", "const defaults = { timeoutMs: 2100 }; request(defaults);");
  write("src/spread.ts", "const options = { timeoutMs: 5000 }; request({ ...options, signal });");
  write("src/conditional.ts", "request(interactive ? { timeoutMs: 1400 } : { timeoutMs: 1500 });");
  write("src/fixed-options.ts", "const options = { timeoutMs: 1200 }; request(options);");
  write(
    "src/local-options.ts",
    "function send() { const options = { timeoutMs: 1300 }; return request(options); }",
  );
  write(
    "src/frozen.ts",
    [
      "const defaults = Object.freeze({ timeoutMs: 1000 });",
      "request({ timeoutMs: cfg.timeoutMs ?? defaults.timeoutMs });",
      "const options = Object.freeze({ timeoutMs: 1600 });",
      "request(options);",
      "request(Object.freeze({ timeoutMs: 1700 }));",
    ].join("\n"),
  );
  write(
    "apps/ios/Client.swift",
    "var request = URLRequest(url: url); request.timeoutInterval = 42\nFoundation.URLRequest(url: url,\n    timeoutInterval: 12\n)",
  );
  write(
    "apps/android/Client.kt",
    "kotlinx.coroutines.withTimeout(2_000L) { fetch() }\nkotlinx.coroutines.withTimeout(\n    timeMillis = 13\n) { work() }\nsend(Runnable {\n    val timeout = 14\n})",
  );
  write(
    "apps/android/Generic.kt",
    [
      "kotlinx.coroutines.withTimeout<Response>(timeMillis = 5000) { work() }",
      "kotlinx.coroutines.withTimeout<Map<String, List<Response?>>>( ",
      "    timeMillis = 5100,",
      ") { work() }",
      "fun <T> request(timeout: Int = 5200) = timeout",
    ].join("\n"),
  );
  write(
    "apps/linux/worker.py",
    "from urllib.request import urlopen as request; request(url, timeout=3)\nrequest(\n    url,\n    timeout=4,\n)\nimport http.client; http.client.HTTPConnection(host, timeout=8)",
  );
  write(
    "apps/linux/config.py",
    "timeout = 5\ndef poll(timeout=6):\n    return timeout\ndef probe[T](timeout=7): return timeout",
  );
  const tmuxScript = "skills/tmux/scripts/wait-for-text.sh";
  write(tmuxScript, readFileSync(new URL(`../../${tmuxScript}`, import.meta.url), "utf8"));
  write(
    "crates/client/src/request.rs",
    [
      "tokio::time::timeout(Duration::from_secs(8), work);",
      "tokio::time::timeout(Duration::from_secs(RequestOptions { timeout: 30, ..options }.timeout), work);",
      "tokio::time::timeout(Duration::from_secs(",
      "    http::RequestOptions",
      "    {",
      "        timeout: 31,",
      "        ..options",
      "    }.timeout),",
      "    work);",
      "tokio::time::timeout::<Reply>(Duration::from_secs(RequestOptions { timeout: 32 }.timeout), work);",
      "let defaults = RequestOptions { timeout: 33 };",
      "tokio::time::timeout(Duration::from_secs({",
      "    let defaults = RequestOptions { timeout: 34, ..options };",
      "    defaults.timeout",
      "}), work);",
      "struct RequestOptions { timeout: u64 }",
      "let opts = RequestOptions { timeout: 35, ..options };",
      "tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      "let opts = RequestOptions { timeout: 36 };",
      "{ let opts = configured; tokio::time::timeout(Duration::from_secs(opts.timeout), work); }",
      '"tokio::time::timeout(Duration::from_secs(opts.timeout), work)"; // tokio::time::timeout(Duration::from_secs(opts.timeout), work)',
      "tokio::time::timeout(Duration::from_secs(opts.headers.timeout), work);",
      "tokio::time::timeout({ let unused = RequestOptions { timeout: 37 }; configured }, work);",
      "let opts = RequestOptions { timeout: 38 };",
      "let opts = configured; tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      "let opts = RequestOptions { timeout: 39 }; tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      "let opts = RequestOptions { timeout: 40 }.with_timeout(configured); tokio::time::timeout(Duration::from_secs(opts.timeout), work);",
      "let opts = RequestOptions { timeout: 41 }; for Wrapped(opts) in rows { tokio::time::timeout(Duration::from_secs(opts.timeout), work); }",
      "fn nested(client: Client, ready: bool) {",
      "    let opts = RequestOptions { timeout: 42 };",
      "    if ready { if enabled { tokio::time::timeout(Duration::from_secs(opts.timeout), work); } }",
      "    let scoped = RequestOptions { timeout: 43 };",
      "    { let scoped = configured; tokio::time::timeout(Duration::from_secs(scoped.timeout), work); }",
      "    for route in routes { tokio::time::timeout(Duration::from_secs(scoped.timeout), work); }",
      "    let separate = RequestOptions { timeout: 44 };",
      "    fn other<T>(client: Client, separate: Options<T>) -> Reply { tokio::time::timeout(Duration::from_secs(separate.timeout), work) }",
      "    let unused = RequestOptions { timeout: 45 };",
      "    if let Some(unused) = configured { tokio::time::timeout(Duration::from_secs(unused.timeout), work); }",
      "    let hidden = RequestOptions { timeout: 46 };",
      "    if let Settings { hidden } = configured { tokio::time::timeout(Duration::from_secs(hidden.timeout), work); }",
      "    match configured { Settings { hidden } => tokio::time::timeout(Duration::from_secs(hidden.timeout), work) }",
      "    let inherited = RequestOptions { timeout: 47 };",
      "    match choice { Some(inherited) => tokio::time::timeout(Duration::from_secs(inherited.timeout), work), None => tokio::time::timeout(Duration::from_secs(inherited.timeout), work) }",
      "}",
    ].join("\n"),
  );
  write(
    "scripts/download.sh",
    [
      "curl --max-time 60 example.test",
      "wget --read-timeout=30",
      "wget --read-timeout 31 --dns-timeout=32 example.test",
      "curl --max-time=0.5 --connect-timeout=4 example.test",
      "tool --timeout-ms 250 --write-timeout=0 --timeout=$configured",
    ].join("\n"),
  );
  write(
    "apps/android/Other.kt",
    "kotlinx.coroutines.withTimeout(settings.timeoutMs ?: 5000) { fetch() }",
  );
  write(
    "crates/client/src/bindings.rs",
    [
      "let typed: RequestOptions = RequestOptions { timeout: 30 }; tokio::time::timeout(Duration::from_secs(typed.timeout), work);",
      "let mut edited = RequestOptions { timeout: 31 }; edited.headers = headers; tokio::time::timeout(Duration::from_secs(edited.timeout), work);",
      "let mut pair: http::Options<Reply> = http::Options { read_timeout: 32, write_timeout: 33 };",
      "pair.read_timeout = configured; tokio::time::timeout(Duration::from_secs(pair.write_timeout), work);",
      "let mut replaced: Options = Options { timeout: 34 }; { replaced = configured; } tokio::time::timeout(Duration::from_secs(replaced.timeout), work);",
      "let unused: RequestOptions = RequestOptions { timeout: 35 };",
      "let mut hidden = Options { timeout: 36 }; { let hidden = configured; tokio::time::timeout(Duration::from_secs(hidden.timeout), work); }",
      "let mut changed = Options { timeout: 37 }; changed.set_timeout(configured); tokio::time::timeout(Duration::from_secs(changed.timeout), work);",
      "let mut kept: Options = Options { timeout: 38 }; stats.kept.timeout = configured; if kept.timeout <= limit { tokio::time::timeout(Duration::from_secs(kept.timeout), work); }",
    ].join("\n"),
  );
  write(
    "src/extra.ts",
    'import {raceWithTimeout,withTimeout} from "openclaw/plugin-sdk/time-runtime"; import { Socket } from "node:net"; const timeoutMs = 30; request({ timeoutMs });\nraceWithTimeout(work, 200, fail);\nwithTimeout(job, 5000); const socket = new Socket(); socket.setTimeout(8000, () => socket.destroy());',
  );
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (warning) =>
    warnings.push(warning),
  );
  expect
    .soft(warnings)
    .toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^skills\/tmux\/scripts\/wait-for-text\.sh:\d+ fixed timeout=[1-9]\d*$/u,
        ),
        "apps/android/Client.kt:6 fixed timeout = 14",
        "crates/client/src/bindings.rs:3 fixed read_timeout: 32",
        "crates/client/src/bindings.rs:5 fixed timeout: 34",
        "crates/client/src/bindings.rs:6 fixed timeout: 35",
        "crates/client/src/bindings.rs:7 fixed timeout: 36",
        "crates/client/src/bindings.rs:8 fixed timeout: 37",
        "src/allowlist.ts:2 fixed timeout: 5200",
        "src/allowlist.ts:3 fixed timeoutMs: 5300",
        "src/allowlist.ts:4 fixed timeoutMs: 5400",
        "src/allowlist.ts:5 fixed timeoutMs: 5500",
        "src/allowlist.ts:6 fixed timeoutMs: 5600",
        "src/allowlist.ts:7 fixed timeoutMs: 5700",
        "crates/client/src/request.rs:11 fixed timeout: 33",
        "crates/client/src/request.rs:19 fixed timeout: 36",
        "crates/client/src/request.rs:23 fixed timeout: 37",
        "crates/client/src/request.rs:24 fixed timeout: 38",
        "crates/client/src/request.rs:27 fixed timeout: 40",
        "crates/client/src/request.rs:28 fixed timeout: 41",
        "crates/client/src/request.rs:35 fixed timeout: 44",
        "crates/client/src/request.rs:37 fixed timeout: 45",
        "crates/client/src/request.rs:39 fixed timeout: 46",
        "apps/linux/config.py:1 fixed timeout = 5",
        "apps/linux/config.py:2 fixed timeout=6",
        "apps/linux/config.py:4 fixed timeout=7",
        "src/remapped.ts:1 fixed timeoutMs: 2450",
        "src/unknown-filter.ts:1 fixed timeoutMs: 2500",
        "src/unknown-filter.ts:2 fixed timeoutMs: 2550",
        "src/unknown-filter.ts:3 fixed timeoutMs: 2650",
        "src/unknown-filter.ts:4 fixed timeoutMs: 2750",
        "src/unknown-filter.ts:5 fixed timeoutMs: 2800",
        "src/axios.ts:1 fixed timeout: 5000",
        "src/report.ts:1 fixed timeoutMs: 5000",
        "src/cloned.ts:5 fixed timeoutMs: 5400",
        "src/gateway/server-methods/example.ts:4 fixed timeoutMs: 5200",
        "src/serialized.ts:7 fixed timeout: 5600",
        "src/cloned.ts:1 fixed timeoutMs: 5000",
        "src/gateway/server-methods/example.ts:2 fixed timeoutMs: 5000",
        "src/serialized.ts:3 fixed timeout: 5200",
        "src/serialized.ts:4 fixed timeout: 5300",
        "src/serialized.ts:5 fixed timeout: 5400",
        "src/serialized.ts:6 fixed timeout: 5500",
        "src/serialized.ts:9 fixed timeoutMs: 5800",
        "src/partial.ts:1 fixed timeoutMs: 3500",
        "src/serialized.ts:11 fixed timeoutMs: 6000",
        "src/serialized.ts:13 fixed timeoutMs: 6300",
        "src/serialized.ts:11 fixed timeoutMs: 6100",
      ]),
    );
  expect(findings).toEqual([
    "src/reused.ts:1 fixed timeoutMs: 2100",
    "apps/android/Client.kt:1 fixed withTimeout(2_000L",
    "apps/android/Client.kt:3 fixed timeMillis = 13",
    "apps/android/Generic.kt:1 fixed timeMillis = 5000",
    "apps/android/Generic.kt:3 fixed timeMillis = 5100",
    "apps/ios/Client.swift:1 fixed timeoutInterval = 42",
    "apps/ios/Client.swift:3 fixed timeoutInterval: 12",
    "apps/linux/worker.py:1 fixed timeout=3",
    "apps/linux/worker.py:4 fixed timeout=4",
    "apps/linux/worker.py:6 fixed timeout=8",
    "crates/client/src/bindings.rs:1 fixed timeout: 30",
    "crates/client/src/bindings.rs:2 fixed timeout: 31",
    "crates/client/src/bindings.rs:3 fixed write_timeout: 33",
    "crates/client/src/bindings.rs:9 fixed timeout: 38",
    "crates/client/src/request.rs:1 fixed timeout(Duration::from_secs(8",
    "crates/client/src/request.rs:2 fixed timeout: 30",
    "crates/client/src/request.rs:6 fixed timeout: 31",
    "crates/client/src/request.rs:10 fixed timeout: 32",
    "crates/client/src/request.rs:13 fixed timeout: 34",
    "crates/client/src/request.rs:17 fixed timeout: 35",
    "crates/client/src/request.rs:26 fixed timeout: 39",
    "crates/client/src/request.rs:30 fixed timeout: 42",
    "crates/client/src/request.rs:32 fixed timeout: 43",
    "crates/client/src/request.rs:42 fixed timeout: 47",
    "scripts/download.sh:1 fixed --max-time 60",
    "scripts/download.sh:2 fixed --read-timeout=30",
    "scripts/download.sh:3 fixed --read-timeout 31",
    "scripts/download.sh:3 fixed --dns-timeout=32",
    "scripts/download.sh:4 fixed --max-time=0.5",
    "scripts/download.sh:4 fixed --connect-timeout=4",
    "scripts/download.sh:5 fixed --timeout-ms 250",
    "src/allowlist.ts:1 fixed timeoutMs: 5000",
    "src/allowlist.ts:2 fixed timeoutMs: 5100",
    "src/array.ts:1 fixed timeoutMs: 3300",
    "src/axios.ts:2 fixed timeout: 5000",
    "src/browser.ts:1 fixed timeout: 9000",
    "src/browser.ts:2 fixed timeout: 5000",
    "src/browser.ts:4 fixed timeout: 5000",
    "src/browser.ts:5 fixed timeout: 6000",
    "src/cloned.ts:2 fixed timeoutMs: 5100",
    "src/cloned.ts:3 fixed timeout: 5200",
    "src/conditional.ts:1 fixed timeoutMs: 1400",
    "src/conditional.ts:1 fixed timeoutMs: 1500",
    "src/constructor.ts:1 fixed requestTimeoutMs: 1900",
    "src/consumed.ts:1 fixed timeoutMs: 1800",
    "src/entries.ts:1 fixed timeoutMs: 2400",
    "src/extra.ts:1 fixed timeoutMs: 30",
    "src/extra.ts:2 fixed raceWithTimeout: 200",
    "src/extra.ts:3 fixed withTimeout: 5000",
    "src/extra.ts:3 fixed socket.setTimeout: 8000",
    "src/filtered.ts:1 fixed timeoutMs: 2600",
    "src/fixed-options.ts:1 fixed timeoutMs: 1200",
    "src/frozen.ts:3 fixed timeoutMs: 1600",
    "src/frozen.ts:5 fixed timeoutMs: 1700",
    "src/gateway/server-methods/example.ts:3 fixed timeoutMs: 5100",
    "src/json-spread.ts:1 fixed timeoutMs: 5000",
    "src/json-spread.ts:2 fixed timeoutMs: 42",
    "src/kept.ts:1 fixed timeoutMs: 2900",
    "src/kept.ts:2 fixed timeoutMs: 3100",
    "src/kept.ts:4 fixed timeoutMs: 4100",
    "src/kept.ts:5 fixed timeoutMs: 4300",
    "src/kept.ts:6 fixed timeoutMs: 4400",
    "src/local-options.ts:1 fixed timeoutMs: 1300",
    "src/partial.ts:2 fixed timeoutMs: 3600",
    "src/removed.ts:3 fixed timeoutMs: 2800",
    "src/roundtrip.ts:1 fixed timeoutMs: 2500",
    "src/sdk.ts:1 fixed timeout: 5000",
    "src/sdk.ts:1 fixed timeout: 30000",
    "src/serialized.ts:1 fixed timeout: 5000",
    "src/serialized.ts:2 fixed timeout: 5100",
    "src/serialized.ts:8 fixed timeoutMs: 5000",
    "src/serialized.ts:9 fixed timeout: 5700",
    "src/serialized.ts:12 fixed timeoutMs: 6200",
    "src/spread.ts:1 fixed timeoutMs: 5000",
    "src/tuples.ts:1 fixed timeoutMs: 3700",
    "src/tuples.ts:3 fixed timeoutMs: 3900",
  ]);
});

it("tracks timeout listeners across synchronous native Promise executors", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const open = (signal = "") => `const r = https.get(url, { timeout: 5000${signal} });`;
  const stop = 'r.once("timeout", () => r.destroy())';
  const wait = (body: string) => "return new Promise((resolve, reject) => " + body + ");";
  const cases = [
    ["return", wait(`{ ${stop}; }`), true],
    ["expression", wait(stop), true],
    ["named-handler", wait('{ function stop() { r.destroy(); } r.once("timeout", stop); }'), true],
    ["global-constructor", `return new globalThis.Promise((() => ${stop}));`, true],
    ["awaited", `return await new Promise(() => ${stop});`, true],
    ["assigned", `const pending = new Promise(function () { ${stop}; }); return pending;`, true],
    ["before-await", `return new Promise(async () => { ${stop}; await ready(); });`, true],
    ["bound-reject", wait('{ r.on("response", resolve); r.on("timeout", reject); }'), true],
    [
      "unobserved-promise",
      'new Promise((_, reject) => r.on("timeout", reject)); return other;',
      false,
    ],
    ["unrelated-reject", 'return new Promise((_, reject) => r.on("timeout", otherReject));', false],
    ["observes", wait('r.once("timeout", notify)'), false],
    ["wrong-event", wait('r.once("response", () => r.destroy()).on("timeout", notify)'), false],
    [
      "other-request",
      wait('{ const second = https.get(url); r.once("timeout", () => second.destroy()); }'),
      false,
    ],
    ["matched-controller", wait('r.once("timeout", () => c.abort())'), true, ", signal: c.signal"],
    [
      "other-controller",
      wait('r.once("timeout", () => other.abort())'),
      false,
      ", signal: c.signal",
    ],
    ["branch", wait(`{ if (enabled) ${stop}; }`), false],
    ["conditional-expression", wait(`enabled && ${stop}`), false],
    ["conditional-executor", `if (enabled) { ${wait(stop)} }`, false],
    ["conditional-constructor", `return enabled && new Promise(() => ${stop});`, false],
    ["deferred-executor", `return () => new Promise(() => ${stop});`, false],
    ["timer", wait(`{ setImmediate(() => ${stop}); }`), false],
    ["microtask", wait(`{ queueMicrotask(() => ${stop}); }`), false],
    ["referenced-executor", `const install = () => ${stop}; return new Promise(install);`, false],
    ["non-native", `return new Deferred(() => ${stop});`, false],
    ["shadowed", `const Promise = Deferred; ${wait(stop)}`, false],
    ["reassigned", `Promise = Deferred; ${wait(stop)}`, false],
    ["global-write", `globalThis.Promise = Deferred; ${wait(stop)}`, false],
    ["node-global-write", `global.Promise = Deferred; ${wait(stop)}`, false],
    [
      "global-shadow",
      `const globalThis = env; return new globalThis.Promise(() => ${stop});`,
      false,
    ],
    ["generator", `return new Promise(function* () { ${stop}; });`, false],
    ["later-executor", `await ready(); ${wait(stop)}`, false],
    ["async-iteration", `for await (const part of chunks) notify(part); ${wait(stop)}`, false],
    ["later-listener", `return new Promise(async () => { await ready(); ${stop}; });`, false],
    ["argument-suspension", `return new Promise(() => ${stop}, await ready());`, false],
    ["outer-exit", `if (done) return; ${wait(stop)}`, false],
    ["inner-exit", wait(`{ if (done) return; ${stop}; }`), false],
    ["removed", wait(`{ ${stop}; r.removeAllListeners("timeout"); }`), false],
    [
      "close-cleanup",
      'const stop = () => r.destroy(); r.once("timeout", stop); r.once("close", () => r.off("timeout", stop));',
      true,
    ],
    [
      "uninvoked-cleanup",
      'const stop = () => r.destroy(); r.once("timeout", stop); function cleanup() { r.off("timeout", stop); }',
      true,
    ],
    ["remove-outer", `${stop}; ${wait('r.removeAllListeners("timeout")')}`, false],
    [
      "maybe-remove-outer",
      `${stop}; ${wait('{ if (done) r.removeAllListeners("timeout"); }')}`,
      false,
    ],
    ["other-removal", `${stop}; ${wait('r.off("timeout", notify)')}`, true],
    [
      "queued-removal",
      wait(`{ ${stop}; queueMicrotask(() => r.removeAllListeners("timeout")); }`),
      false,
    ],
    ["replaced-duration", wait(`{ ${stop}; r.setTimeout(configured); }`), false],
    ["replaced-listener", `r.once = notify; ${wait(stop)}`, false],
  ] as const;
  for (const [name, body, , signal] of cases) {
    write(
      `src/${name}.ts`,
      `import https from "node:https";\nasync function run() { const c = new AbortController(), other = new AbortController(); ${open(signal)} ${body} }`,
    );
  }
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const expected = (blocking: boolean) =>
    cases
      .filter((row) => row[2] === blocking)
      .map(([name]) => `src/${name}.ts:2 fixed timeout: 5000`)
      .toSorted();
  expect.soft(findings.toSorted()).toEqual(expected(true));
  expect(warnings.toSorted()).toEqual(expected(false));
});

it("distinguishes terminating request listeners from skipped installs and unbound calls", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const once = (handler: string) => `r.once("timeout", ${handler});`;
  const stop = once("() => r.destroy()");
  const cases = [
    ...(
      [
        ["", "r.destroy", true],
        ["", "r.abort", true],
        ["const alias = r; const stop = alias.destroy;", "stop", true],
        ["const other = http.get(url);", "other.destroy", false],
        ["r.abort = notify;", "r.abort", false],
        ["const alias = r; alias.destroy = notify;", "r.destroy", false],
        ["", "r.end", false],
        ["const detached = r.destroy;", "() => detached()", false],
        ["function inner() { this.destroy(); }", "function () { inner(); }", false],
        ["", "function () { this.destroy(); }", true],
      ] as const
    ).map(
      ([setup, handler, blocks]) =>
        [setup + once(handler), setup + `r.setTimeout(5000, ${handler});`, blocks] as const,
    ),
    ...(
      [
        [`if (observeOnly) return r; ${stop}`, false],
        [`if (debug) { if (closed) throw error; } ${stop}`, false],
        [`if (waiting) await ready(); ${stop}`, false],
        ['r.setHeader("x", await ready()).once("timeout", r.destroy);', false],
        ['await r.once("timeout", r.destroy);', true],

        [`if (enabled) { ${stop} }`, false],
        [`queueMicrotask(() => { ${stop} });`, false],
        [`if (debug) notify(); ${stop}`, true],
        [`notify(() => { return; }); ${stop}`, true],
        [`return new Promise(() => { ${once("r.abort")} });`, true],
        [`return new Promise(() => { if (done) return; ${once("r.abort")} });`, false],
        ['r.once("timeout", r.destroy).off("timeout", r.destroy);', false],
        ['r.once("timeout", r.abort).off("timeout", r.destroy);', true],
        [
          'r.once("timeout", r.destroy).once("timeout", r.destroy).off("timeout", r.destroy);',
          true,
        ],
      ] as const
    ).map(([body, blocks]) => [body, "r.setTimeout(5000); " + body, blocks] as const),
  ];
  const rows = cases.flatMap(([option, setter, blocks]) => [
    [`const r = http.get(url, { timeout: 5000 }); ${option}`, "timeout", blocks] as const,
    [`const r = http.get(url); ${setter}`, "r.setTimeout", blocks] as const,
  ]);
  const file = "src/listeners.ts";
  write(
    file,
    [
      'import http from "node:http";',
      ...rows.map(([body], i) => `async function run${i}() { ${body} }`),
    ].join("\n"),
  );
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const expected = (blocking: boolean) =>
    rows.flatMap(([, key, blocks], i) =>
      blocks === blocking ? [`${file}:${i + 2} fixed ${key}: 5000`] : [],
    );
  expect.soft(findings).toEqual(expected(true));
  expect(warnings).toEqual(expected(false));
});

it("checks explicitly bound timeout handlers without equating fresh functions", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const off = (callback: string) => `r.off("timeout", ${callback});`;
  const error = 'new Error("timed out")';
  const boundDestroy = `r.destroy.bind(r, ${error})`;
  const listenerCases = [
    ["", "r.destroy.bind(r)", "", true],
    ["const same = r; const abort = same.abort;", "abort.bind(same)", "", true],
    ["const stop = r.destroy.bind(r); const alias = stop;", "alias", off("stop"), false],
    ["const stop = r.destroy.bind(r); const alias = stop;", "stop", off("alias"), false],
    ["const stop = r.destroy.bind(r);", "stop", off("r.destroy.bind(r)"), true],
    ["", "r.abort.bind(r)", off("r.abort"), true],
    ["", "r.abort", off("r.abort.bind(r)"), true],
    ["const other = http.get(url);", "r.destroy.bind(other)", "", false],
    ["const other = http.get(url);", "other.destroy.bind(other)", "", false],
    ["", "unknown.destroy.bind(r)", "", false],
    ["const same = r; same.abort = notify;", "r.abort.bind(r)", "", false],
    ["r.destroy.bind = notify;", "r.destroy.bind(r)", "", false],
    ["", "r.destroy.bind()", "", false],
    ["", "r.destroy.bind(...args)", "", false],
    ["", "r.destroy.bind(r, reason)", "", false],
    ["", "r.end.bind(r)", "", false],
    ["", "() => r.destroy.bind(r)", "", false],
    ["const same = c;", "same.abort.bind(c)", "", true],
    ["const other = new AbortController();", "other.abort.bind(other)", "", false],
  ] as const;
  const rows = [
    ...listenerCases.flatMap(([setup, callback, cleanup, blocks]) =>
      [
        ["timeout", "timeout: 5000, ", `r.once("timeout", ${callback});`],
        ["r.setTimeout", "", `r.setTimeout(5000, ${callback});`],
      ].map(
        ([key, timeout, install]) =>
          [
            `const r = http.get(url, { ${timeout}signal: c.signal }); ${setup} ${install} ${cleanup}`,
            key,
            blocks,
          ] as const,
      ),
    ),
    ...(
      [
        ["", "c.abort.bind(c)", false],
        ["const signal = c.signal; http.get(url, { signal });", "c.abort.bind(c)", true],
        ["record(c.signal);", "c.abort.bind(c)", false],
        ["record(c);", "c.abort.bind(c)", false],
        ["fetch(url, {headers:{data:c.signal}});", "c.abort.bind(c)", false],
        ["fetch(url, {signal:AbortSignal.any([c.signal])});", "c.abort.bind(c)", true],
        ["const r = http.get(url);", "r.destroy.bind(r)", true],
        ["const other = new AbortController();", "c.abort.bind(other)", false],
        ["c.abort = notify;", "c.abort.bind(c)", false],
        ["", "unknown.abort.bind(unknown)", false],
        ["", "notify.bind(c)", null],
      ] as const
    ).map(
      ([setup, callback, blocks]) =>
        [`${setup} setTimeout(${callback}, 5000);`, "setTimeout", blocks] as const,
    ),
    ...(
      [
        ["", boundDestroy, true],
        ["", "r.destroy.bind(r, new Error())", true],
        ["", "r.destroy.bind(r, ...args)", false],
        ["", `r.destroy.bind(r, ${error}, extra)`, false],
        ["", "r.destroy.bind(r, new Error(message))", false],
        ["const other = http.get(url);", `r.destroy.bind(other, ${error})`, false],
        ["r.destroy = notify;", boundDestroy, false],
        ["r.destroy.bind = notify;", boundDestroy, false],
        ["class Error {}", boundDestroy, false],
        ["globalThis.Error = Other;", boundDestroy, false],
        ["", `r.abort.bind(r, ${error})`, false],
      ] as const
    ).map(
      ([setup, callback, blocks]) =>
        [
          `const r = http.request("http://127.0.0.1"); ${setup} r.setTimeout(5000, ${callback});`,
          "r.setTimeout",
          blocks,
        ] as const,
    ),
  ];
  const expected = (blocks: boolean) =>
    rows
      .flatMap(([, key, result], i) =>
        result === blocks ? [`src/case-${i}.ts:2 fixed ${key}: 5000`] : [],
      )
      .toSorted();
  for (const [i, [body]] of rows.entries()) {
    write(
      `src/case-${i}.ts`,
      `import http from "node:http";\nconst c = new AbortController(); ${body}`,
    );
  }
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  expect.soft(findings.toSorted()).toEqual(expected(true));
  expect(warnings.toSorted()).toEqual(expected(false));
});

it("blocks request deadlines through expressions that always evaluate the terminating call", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    ["() => req.destroy()", true],
    ["() => void req.destroy()", true],
    ["() => (req.abort())", true],
    ["() => void (req.destroy satisfies Function)()", true],
    ["() => { (req.destroy()! satisfies unknown); }", true],
    ["() => { return <unknown>(void (void (req.abort() as unknown))); }", true],
    ["() => void (flag && req.destroy())", false],
    ["() => void (flag ? req.destroy() : notify())", false],
    ["() => void req.destroy", false],
    ["() => void queueMicrotask(() => req.destroy())", false],
    ["() => void other.destroy()", false],
    ["() => void other?.destroy()", false],
    ["() => void (flag && req.destroy?.())", false],
    ["() => { req.destroy = notify; req.destroy?.(); }", false],
    ["() => void req.destroy?.()", true],
    ["() => void req?.destroy()", true],
    ["() => void (req?.destroy)()", true],
    ["() => (void req.destroy)()", false],
    ["function* () { void req.destroy(); }", false],
    ["() => void notify?.(req.destroy())", false],
    ["async () => { await ready(); return void req.destroy(); }", false],
    ["void (() => req.destroy())", false],
  ] as const;
  const rows = cases.flatMap(([callback, blocks]) => [
    [
      `const req = http.get(url, { timeout: 5000 }); req.once("timeout", ${callback});`,
      "timeout",
      blocks,
    ] as const,
    [
      `const req = http.get(url); req.setTimeout(5000, ${callback});`,
      "req.setTimeout",
      blocks,
    ] as const,
  ]);
  const file = "src/handlers.ts";
  write(
    file,
    [
      'import http from "node:http";',
      ...rows.map(([body], i) => `function run${i}(other) { ${body} }`),
    ].join("\n"),
  );
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const expected = (blocking: boolean) =>
    rows.flatMap(([, key, blocks], i) =>
      blocks === blocking ? [`${file}:${i + 2} fixed ${key}: 5000`] : [],
    );
  expect.soft(findings).toEqual(expected(true));
  expect(warnings).toEqual(expected(false));
});

it("blocks request timeouts only when every handler path ends the request or its caller's wait", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const setter = (handler: string) => `req.setTimeout(5000, ${handler});`;
  const reject = setter("() => pending.reject(error)");
  const cases = [
    [setter("() => { if (verbose) { req.destroy(error); } else { req.destroy(); } }"), true],
    [setter("() => { if (verbose) return void req.abort(); notify(); req.destroy(); }"), true],
    [setter("() => { if (verbose) { req.destroy(); } }"), false],
    [setter("() => { if (verbose) return; req.destroy(); }"), false],
    [setter("() => { if (verbose) throw error; req.destroy(); }"), false],
    [setter("async () => { if (verbose) await ready(); req.destroy(); }"), false],
    [
      setter("() => { if (verbose) req.abort(); else queueMicrotask(() => req.destroy()); }"),
      false,
    ],
    [setter("() => { try { log.warn(error); } finally { req.destroy(); } }"), true],
    [setter("() => { try { if (verbose) return; throw error; } finally { req.abort(); } }"), true],
    [setter("() => { try { notify(); } finally { if (verbose) req.destroy(); } }"), false],
    [setter("async () => { try { await ready(); } finally { req.destroy(); } }"), false],
    [setter("() => { try { while (verbose) notify(); } finally { req.destroy(); } }"), false],
    [`${reject} const response = await pending.promise; return transform(response);`, true],
    [`${reject} await pending.promise; notify();`, true],
    [`${reject} return pending.promise;`, true],
    [`${reject} return await pending.promise;`, true],
    [`${reject} return other.promise;`, false],
    [`${reject} const separate = Promise.withResolvers(); return separate.promise;`, false],
    [`${reject} if (verbose) await pending.promise;`, false],
    [`${reject} if (verbose) return; return pending.promise;`, false],
    [`${reject} await ready(); await pending.promise;`, false],
    [`${reject} queueMicrotask(async () => { await pending.promise; });`, false],
    [`${reject} void pending.promise;`, false],
    [`await pending.promise; ${reject}`, false],
    [`await ready(); ${reject} return pending.promise;`, true],
  ] as const;
  const file = "src/outcomes.ts";
  write(
    file,
    [
      'import http from "node:http";',
      ...cases.map(
        ([body], i) =>
          `async function run${i}(verbose, other) { const pending = Promise.withResolvers(); const req = http.get(url); ${body} }`,
      ),
    ].join("\n"),
  );
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const expected = (blocking: boolean) =>
    cases.flatMap(([, blocks], i) =>
      blocks === blocking ? [`${file}:${i + 2} fixed req.setTimeout: 5000`] : [],
    );
  expect.soft(findings).toEqual(expected(true));
  expect(warnings).toEqual(expected(false));
});

it("distinguishes an observed request promise from a discarded timeout notification", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const cases = [
    ["return WAIT;", "reject", true],
    ["const response = await WAIT; return transform(response);", "reject", true],
    ["const pending = WAIT; return pending;", "reject", true],
    ["const pending = WAIT; return pending.then(parseResponse);", "reject", true],
    ["const parsed = WAIT.then(parseResponse); await parsed.then(format);", "reject", true],
    ["return WAIT.then(parseResponse);", "resolve", false],
    ["return WAIT.then(parseResponse, recover).then(format);", "reject", false],
    ["return WAIT.then(...handlers);", "reject", false],
    ["return WAIT.then(parseResponse).catch(recover);", "reject", false],
    ["WAIT.then(parseResponse); return other.then(format);", "reject", false],
    ["if (enabled) await WAIT.then(parseResponse);", "reject", false],
    [
      "const pending = WAIT; pending.then = recover; return pending.then(parseResponse);",
      "reject",
      false,
    ],
    [
      "const parsed = WAIT.then(parseResponse); parsed.then = recover; return parsed.then(format);",
      "reject",
      false,
    ],
    ["return WAIT.then?.(parseResponse);", "reject", false],
    ["const pending = WAIT; return pending[method](parseResponse);", "reject", false],
    ["const pending = WAIT; const loop = loop.then(parseResponse); return loop;", "reject", false],
    ["WAIT.catch(log);", "reject", false],
    ["WAIT.catch(log); return other;", "reject", false],
    ["const pending = WAIT; if (enabled) await pending;", "reject", false],
    ["const pending = WAIT; if (done) return; await pending;", "reject", false],
    ["WAIT.catch(log);", "() => req.destroy()", true],
    ["WAIT.catch(log);", "() => req.abort()", true],
  ] as const;
  const rows = ["before", "inside", "withResolvers"].flatMap((owner) =>
    ["timeout", "req.setTimeout"].flatMap((key) =>
      cases.map(([observe, handler, blocks]) => {
        const option = key === "timeout";
        const open = option
          ? "const req = http.get(url, { timeout: 5000 });"
          : "const req = http.get(url);";
        const listen =
          'req.once("response", resolve); ' +
          (option ? `req.once("timeout", ${handler});` : `req.setTimeout(5000, ${handler});`);
        const inside = owner === "inside";
        const promise = `new Promise((resolve, reject) => { ${inside ? open : ""} ${listen} })`;
        const body =
          owner === "withResolvers"
            ? `const {promise, resolve, reject} = Promise.withResolvers(); ${open} ${listen} ${observe.replace("WAIT", "promise")}`
            : `${inside ? "" : open} ${observe.replace("WAIT", promise)}`;
        return { body, key, blocks };
      }),
    ),
  );
  const file = "src/waits.ts";
  write(
    file,
    [
      'import http from "node:http";',
      ...rows.map(({ body }, i) => `async function run${i}() { ${body} }`),
    ].join("\n"),
  );
  const warnings: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    warnings.push(message),
  );
  const expected = (blocking: boolean) =>
    rows.flatMap(({ key, blocks }, i) =>
      blocks === blocking ? [`${file}:${i + 2} fixed ${key}: 5000`] : [],
    );
  expect.soft(findings).toEqual(expected(true));
  expect(warnings).toEqual(expected(false));
});

it("blocks cancellation timers only when connected work can outlive setup", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const start = (clock = "setTimeout") => `${clock}(() => gate.abort(), 5000)`;
  const arm = `if (enabled) handle = ${start()};`;
  const clear = "clearTimeout(handle);";
  const protect = (setup: string, cleanup = clear) => `try { ${setup} } finally { ${cleanup} }`;
  const cases = [
    ["conditional-install", protect(arm + " prepare();"), false],
    ["adjacent-install", arm + " " + protect("prepare();"), false],
    [
      "conditional-value",
      `const timer = enabled ? ${start()} : undefined; ` +
        protect("prepare();", "clearTimeout(timer);"),
      false,
    ],
    ["try-return", protect(arm + " if (done) return work(); throw error;"), false],
    [
      "catch-throw",
      `try { ${arm} work(); } catch (error) { throw error; } finally { ${clear} }`,
      false,
    ],
    ["await-after-clear", protect(arm, clear + " await work();"), false],
    ["await-before-arm", protect("await ready(); " + arm), false],
    [
      "qualified",
      protect(
        `if (enabled) handle = ${start("window.setTimeout")};`,
        "window.clearTimeout(handle);",
      ),
      false,
      "window.setTimeout",
    ],
    [
      "node-alias",
      protect(
        `if (enabled) handle = ${start("schedule")};`,
        "const saved = handle; cancel(saved);",
      ),
      false,
      "schedule",
    ],
    [
      "safe-alias",
      protect(`if (enabled) handle = ${start("safe")};`, "globalThis.clearTimeout(handle);"),
      false,
      "safe",
    ],
    [
      "clear-alias",
      "const stop = globalThis.clearTimeout; " + protect(arm, "stop(handle);"),
      false,
    ],
    ["await-in-try", protect(arm + " await work();"), true],
    [
      "await-in-catch",
      `try { ${arm} work(); } catch (error) { await recover(error); } finally { ${clear} }`,
      true,
    ],
    ["await-in-finally", protect(arm, "await work(); " + clear), true],
    ["yield-in-try", protect(arm + " yield work();"), true],
    ["async-dispose", protect("await using resource = open(); " + arm), true],
    ["conditional-clear", protect(arm, "if (done) " + clear), true],
    ["unrelated-handle", protect(arm, "clearTimeout(other);"), true],
    ["shadowed-handle", protect(arm, "const handle = other; " + clear), true],
    ["overwritten-handle", protect(arm + " handle = other;"), true],
    ["stale-copy", "const saved = handle; " + protect(arm, "clearTimeout(saved);"), true],
    ["wrong-api", protect(arm, "other.clearTimeout(handle);"), true],
    ["shadowed-clear", "const clearTimeout = record; " + protect(arm), true],
    ["destructured-overwrite", protect(arm + " [handle] = [other];"), true],
    [
      "closure-overwrite",
      "const replace = () => { handle = other; }; " + protect(arm + " replace();"),
      true,
    ],
    ["skipped-finally", arm + " if (done) return; " + protect("work();"), true],
    ["cleanup-return", protect(arm, "if (done) return; " + clear), true],
    ["cleanup-throw", protect(arm, "if (done) throw error; " + clear), true],
    ["fallible-prefix", protect(arm, "notify(); " + clear), true],
    ["deferred-clear", protect(arm, "queueMicrotask(() => clearTimeout(handle));"), true],
    ["deferred-arm", protect("queueMicrotask(() => { " + arm + " });"), true],
    ["repeated-arm", protect(`while (more()) { ${arm} }`), true],
  ] as const;
  const expected: [string[], string[]] = [[], []];
  for (const [name, body, blocks, clock = "setTimeout"] of cases) {
    for (const connected of [false, true]) {
      const file = `src/${name}${connected ? "-connected" : ""}.ts`;
      write(
        file,
        [
          'import { setTimeout as schedule, clearTimeout as cancel } from "node:timers";',
          'import { setSafeTimeout as safe } from "./utils/timer-delay.js";',
          `async function${name === "yield-in-try" ? "*" : ""} setup(enabled, done, other) {`,
          "  const gate = new AbortController(); let handle;",
          connected
            ? "const active = fetch(url, {signal: gate.signal}); " +
              body.replaceAll("work()", "active")
            : body,
          "}",
        ].join("\n"),
      );
      expected[connected && blocks ? 0 : 1].push(`${file}:5 fixed ${clock}: 5000`);
    }
  }
  const advisories: string[] = [];
  const findings = await findNewFixedTimeouts(root, ["--base", "HEAD"], (message) =>
    advisories.push(message),
  );
  expect.soft(findings.toSorted()).toEqual(expected[0].toSorted());
  expect(advisories.toSorted()).toEqual(expected[1].toSorted());
});

it("connects cancellation timers to reachable signal consumers of the same controller", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const arm = "setTimeout(() => alias.abort(), 5000)";
  const fetch = "await fetch(url, {signal: c.signal});";
  const drain = "await pipe(source, sink, {signal: c.signal});";
  const rows = [
    [`const h = ${arm}; try { ${drain} } finally { clearTimeout(h); }`, true],
    [
      `const h = ${arm}; try { await unrelated.pipeline(source, sink, {signal: c.signal}); } finally { clearTimeout(h); }`,
      false,
    ],
    [`${arm}; await pipe({signal:c.signal}, sink);`, false],
    [`${arm}; await pipe(source, {signal:c.signal});`, false],
    [`${arm}; await pipe(source, {signal:c.signal}, sink);`, false],
    [`${arm}; await pipe(source, transform, {signal:c.signal, *[Symbol.iterator]() {}});`, false],
    [`${arm}; await pipe(source, transform, {...unknown, signal:c.signal});`, false],
    [
      `${arm}; const options = {signal: alias.signal}; await streams.pipeline([source, sink], options);`,
      true,
    ],
    [
      `${arm}; const {pipeline: drain} = streams; await drain(source, sink, {signal: alias.signal});`,
      true,
    ],
    [`if (skip) { ${arm}; return; } ${fetch}`, false],
    [`if (skip) { ${fetch} return; } ${arm};`, false],
    [`if (skip) { ${arm}; } else { ${fetch} }`, false],
    [`if (skip) { ${fetch} } else { setTimeout(c.abort.bind(alias), 5000); }`, false],
    [`if (skip) { ${arm}; ${fetch} return; }`, true],
    [`if (skip) { ${arm}; } else { notify(); } ${fetch}`, true],
    [`if (skip) { ${arm}; } else { ${drain} } ${fetch}`, true],
    [`for (const side of sides) { if (side) { ${arm}; } else { ${fetch} } }`, true],
  ] as const;
  const file = "src/cancel.ts";
  write(
    file,
    [
      'import {pipeline as pipe} from "node:stream/promises"; import * as streams from "node:stream/promises";',
      ...rows.map(
        ([body], i) =>
          `async function run${i}(skip) { const c = new AbortController(), alias = c; ${body} }`,
      ),
    ].join("\n"),
  );
  const advisories: string[] = [];
  const hits = await findNewFixedTimeouts(root, ["--base", "HEAD"], (s) => advisories.push(s));
  const expected = (blocking: boolean) =>
    rows.flatMap(([, result], i) =>
      result === blocking ? [`${file}:${i + 2} fixed setTimeout: 5000`] : [],
    );
  expect.soft(hits).toEqual(expected(true));
  expect(advisories).toEqual(expected(false));
});

it("selects native HTTP options per address alternative and preserves a shared presence guard", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const url = '"http://example.test"';
  const based = `new URL("/health", ${url})`;
  const rows = ["timeout", "signal"].flatMap((field) => {
    const bag = (ms: string) =>
      `{hostname:"example.test", ${field}: ${field === "signal" ? `AbortSignal.timeout(${ms})` : ms}}`;
    const fixed = bag("5000");
    const first = `ms == null ? ${fixed} : ${url}`;
    const configured = bag("ms");
    const cases: readonly (readonly [string, boolean, boolean])[] = [
      ...[url, based].flatMap((address) =>
        ["", ", onResponse"].map(
          (callback) => [`flag ? ${address} : ${fixed}${callback}`, true, true] as const,
        ),
      ),
      [`flag ? ${based} : ${fixed}`, false, field === "signal"],
      [`flag ? new URL("/health", "https://example.test") : ${fixed}`, true, false],
      [`flag ? "ftp://example.test" : ${fixed}`, true, false],
      [`flag ? payload : ${fixed}`, true, false],
      [`${url}, {}, ${fixed}`, true, false],
      [`${first}, ms == null ? null : ${configured}`, true, false],
      [`${first}, ms == null ? null : ${configured}, onResponse`, true, false],
      [`${first}, ms == null ? () => {} : ${configured}`, true, false],
      [`ms != null ? ${url} : ${fixed}, ms == null ? null : ${configured}`, true, false],
      [`ms == null ? ${based} : ${configured}, ms == null ? ${fixed} : null`, true, false],
      [`${first}, flag ? null : ${configured}`, true, true],
      [`${first}, other == null ? null : ${configured}`, true, true],
      [`${first}, ms == null ? null : ${bag("other")}`, true, true],
      [`${first}, ms === null ? null : ${configured}`, true, true],
    ];
    return cases.map(([args, terminate, blocks]) => ({
      body: `const req = http.get(${args}); req.once("timeout", ${terminate ? "() => req.destroy()" : "notify"});`,
      label: field === "signal" ? "AbortSignal.timeout" : "timeout",
      blocks,
    }));
  });
  const file = "src/request.ts";
  write(
    file,
    [
      'import http from "node:http";',
      ...rows.map(
        ({ body }, i) => `function run${i}(ms, other, flag, onResponse, payload) { ${body} }`,
      ),
    ].join("\n"),
  );
  const advisories: string[] = [];
  const hits = await findNewFixedTimeouts(root, ["--base", "HEAD"], (s) => advisories.push(s));
  const expected = (blocking: boolean) =>
    rows.flatMap(({ blocks, label }, i) =>
      blocks === blocking ? [`${file}:${i + 2} fixed ${label}: 5000`] : [],
    );
  expect.soft(hits).toEqual(expected(true));
  expect(advisories).toEqual(expected(false));
});

it("uses Node parameter roles and separates only disconnected cancellation paths", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const request = (args: string) =>
    `const req = get(${args}); req.once("timeout", () => req.destroy());`;
  const url = 'new URL("/health", base)';
  const choice = `ms == null ? {timeout:5000} : ${url}`;
  const arm = "setTimeout(() => c.abort(), 5000);";
  const use = "await pipe(stages, {signal:c.signal});";
  const fetch = "await fetch(endpoint, {signal:c.signal});";
  const failure = 'throw new Error("skipped");';
  const cases = [
    [
      "dynamic-endpoint",
      request("endpoint, flag ? {signal:AbortSignal.timeout(5000)} : undefined, cb"),
      "AbortSignal.timeout",
      true,
    ],
    [
      "computed-endpoint",
      "const address = (): string => endpoint; " +
        request("address(), flag ? {signal:AbortSignal.timeout(5000)} : undefined, cb"),
      "AbortSignal.timeout",
      true,
    ],
    ["object-base", request(`flag ? ${url} : {timeout:5000}`), "timeout", true],
    [
      "runtime-base",
      request('flag ? new URL("/health", endpoint) : {timeout:5000}'),
      "timeout",
      true,
    ],
    [
      "wrong-static-scheme",
      request('flag ? new URL("https://example.test", endpoint) : {timeout:5000}'),
      "timeout",
      false,
    ],
    ["paired-callback", request(`${choice}, ms == null ? cb : {timeout:ms}, cb`), "timeout", false],
    ["independent-callback", request(`${choice}, flag ? cb : {timeout:ms}, cb`), "timeout", true],
    ["wrong-setting", request(`${choice}, ms == null ? cb : {timeout:other}, cb`), "timeout", true],
    [
      "data-not-callback",
      request(`${choice}, ms == null ? {headers:{}} : {timeout:ms}, cb`),
      "timeout",
      false,
    ],
    [
      "callback-slot-data",
      request("endpoint, {}, {signal:AbortSignal.timeout(5000)}"),
      "AbortSignal.timeout",
      false,
    ],
    ["tuple", `${arm} ${use}`, "setTimeout", true],
    [
      "conditional-pipeline",
      `${arm} const opts = flag ? {signal:c.signal} : {}; await pipe(source, sink, opts);`,
      "setTimeout",
      true,
    ],
    ["short-tuple", `${arm} await pipe(single, {signal:c.signal});`, "setTimeout", false],
    ["optional-stage", `${arm} await pipe(optional, {signal:c.signal});`, "setTimeout", false],
    ["unknown-arity", `${arm} await pipe(list, {signal:c.signal});`, "setTimeout", false],
    [
      "stream-data-alternative",
      `${arm} await pipe(source, sink, flag ? {signal:c.signal} : stream);`,
      "setTimeout",
      false,
    ],
    ["throw-before-use", `if (flag) { ${arm} ${failure} } ${fetch}`, "setTimeout", false],
    ["throw-before-timer", `if (flag) { ${fetch} ${failure} } ${arm}`, "setTimeout", false],
    [
      "caught-throw",
      `try { if (flag) { ${arm} ${failure} } } catch {} ${fetch}`,
      "setTimeout",
      true,
    ],
    [
      "finally-use",
      `try { if (flag) { ${arm} ${failure} } } finally { ${fetch} }`,
      "setTimeout",
      true,
    ],
    ["same-path", `if (flag) { ${arm} ${fetch} ${failure} }`, "setTimeout", true],
    [
      "fresh-loop-owner",
      `for (const side of sides) { const c = new AbortController(); try { if (side) { ${arm} ${failure} } ${fetch} } catch {} }`,
      "setTimeout",
      false,
    ],
    [
      "shared-loop-owner",
      `for (const side of sides) { try { if (side) { ${arm} ${failure} } ${fetch} } catch {} }`,
      "setTimeout",
      true,
    ],
  ] as const;
  for (const [name, body] of cases) {
    write(
      `src/${name}.ts`,
      [
        'import {get} from "node:http"; import {pipeline as pipe} from "node:stream/promises"; import type {Readable, Writable} from "node:stream";',
        "type Stages = readonly [Readable, Writable];",
        "async function run(endpoint: string, cb: () => void, flag: boolean, ms: number | undefined, stages: Stages, single: [Readable], optional: [Readable, Writable?], list: Readable[]) {",
        `const base = new URL("http://example.test"), c = new AbortController(); ${body} }`,
      ].join("\n"),
    );
  }
  const advisories: string[] = [];
  const hits = await findNewFixedTimeouts(root, ["--base", "HEAD"], (s) => advisories.push(s));
  const expected = (blocking: boolean) =>
    cases
      .filter((row) => row[3] === blocking)
      .map(([name, , label]) => `src/${name}.ts:4 fixed ${label}: 5000`)
      .toSorted();
  expect.soft(hits.toSorted()).toEqual(expected(true));
  expect(advisories.toSorted()).toEqual(expected(false));
});

it("uses callable, address, and minimum stage evidence for Node option slots", async () => {
  const { root, write, git } = timeoutFixture();
  git("commit", "--allow-empty", "-m", "base");
  const signal = "{signal: AbortSignal.timeout(5000)}";
  const paired = (callback: string, guard = "ms == null", override = "ms") =>
    `get(ms == null ? {timeout:5000} : "http://example.test", ${guard} ? ${callback} : {timeout:${override}}).once("timeout", function () { this.destroy(); });`;
  const get = (address: string) => `get(${address}, enabled ? ${signal} : undefined);`;
  const pipe = (stages: string) => `await pipe(${stages}, ${signal});`;
  const cases = [
    ["callbackMember", paired("handlers.response"), "timeout", false],
    ["callbackResult", paired("handlers.make()"), "timeout", false],
    ["independentGuard", paired("handlers.response", "enabled"), "timeout", true],
    ["independentSetting", paired("handlers.response", "ms == null", "other"), "timeout", true],
    ["unknownCallback", paired("handlers.unknown"), "timeout", true],
    ["anyCallback", paired("handlers.anything"), "timeout", true],
    ["dataMember", paired("handlers.headers"), "timeout", false],
    [
      "knownMismatch",
      `const url: string = "https://example.test"; const alias = url; ${get("alias")}`,
      "AbortSignal.timeout",
      false,
    ],
    [
      "knownMatch",
      `const url: string = "http://example.test"; ${get("url")}`,
      "AbortSignal.timeout",
      true,
    ],
    [
      "knownMismatchRequiredConfig",
      'const url: string = "https://example.test"; get(url,' + signal + ");",
      "AbortSignal.timeout",
      false,
    ],
    ["wrongNarrow", get("wrongNarrow"), "AbortSignal.timeout", false],
    ["narrowAddress", get("narrow"), "AbortSignal.timeout", true],
    ["patternAddress", get("pattern"), "AbortSignal.timeout", true],
    ["unknownAddress", get("handlers.unknown"), "AbortSignal.timeout", false],
    ["anyAddress", get("handlers.anything"), "AbortSignal.timeout", false],
    ["spreadTail", pipe("[source, ...tail]"), "AbortSignal.timeout", true],
    ["spreadTuple", pipe("[...tail]"), "AbortSignal.timeout", true],
    ["spreadLiteral", pipe("[source,...[sink]]"), "AbortSignal.timeout", true],
    ["spreadSingle", pipe("[...single]"), "AbortSignal.timeout", false],
    ["spreadOptional", pipe("[source, ...optional]"), "AbortSignal.timeout", false],
    ["spreadUnknown", pipe("[source, ...list]"), "AbortSignal.timeout", false],
  ] as const;
  const file = "src/node-options.ts";
  const declarations = [
    'import {get} from "node:http"; import {pipeline as pipe} from "node:stream/promises"; import type {Readable, Transform, Writable} from "node:stream";',
    "declare const handlers: { response(): void; make(): () => void; unknown: unknown; anything: any; headers: { accept: string } };",
    'declare const narrow: "http://example.test", wrongNarrow: "https://example.test", pattern: `http://${string}`, enabled: boolean, ms: number | undefined, other: number;',
    "declare const source: Readable, sink: Writable, tail: readonly [Transform, Writable], single: [Readable], optional: [Writable?], list: Writable[];",
  ];
  write(
    file,
    [...declarations, ...cases.map(([name, body]) => `async function ${name}() { ${body} }`)].join(
      "\n",
    ),
  );
  const advisories: string[] = [];
  const hits = await findNewFixedTimeouts(root, ["--base", "HEAD"], (s) => advisories.push(s));
  const expected = (blocking: boolean) =>
    cases.flatMap((row, i) =>
      row[3] === blocking ? [`${file}:${declarations.length + i + 1} fixed ${row[2]}: 5000`] : [],
    );
  expect.soft(hits).toEqual(expected(true));
  expect(advisories).toEqual(expected(false));
});
