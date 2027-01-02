import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { normalizeCronJobInput, normalizeCronJobPatch } from "../cron/normalize.js";
import type { CronRunLogEntry } from "../cron/run-log-types.js";
import { cronTestJob } from "../cron/service.fixture-builders.test-support.js";
import { applyJobPatch, createJob } from "../cron/service/jobs.js";
import type { CronDeliveryPreview, CronJob, CronJobCreate, CronJobPatch } from "../cron/types.js";
import { redactSensitiveText } from "../logging/redact.js";
import { ExitError } from "../runtime.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { registerCronCli } from "./cron-cli.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { formatCliFailureLines, formatCliJsonFailure } from "./failure-output.js";

const mocks = vi.hoisted(() => {
  const defaultRuntime = {
    log: vi.fn(),
    error: vi.fn(),
    writeStdout: vi.fn<(value: string) => void>(),
    writeJson: vi.fn((value: unknown, space = 2) => {
      defaultRuntime.writeStdout(JSON.stringify(value, null, space > 0 ? space : undefined));
    }),
    exit: vi.fn((code: number) => {
      throw new Error(`__exit__:${code}`);
    }),
  };
  return {
    defaultRuntime,
    callGatewayFromCli: vi.fn(),
  };
});

const { defaultRuntime, callGatewayFromCli } = mocks;

const defaultGatewayMock = async (method: string, _opts: unknown, params?: unknown) => {
  if (method === "cron.status") {
    return { enabled: true };
  }
  if (method === "cron.list") {
    return cronPage([]);
  }
  if (method === "system.info") {
    return { platform: "linux" };
  }
  return { ok: true, params };
};
callGatewayFromCli.mockImplementation(defaultGatewayMock);

afterEach(vi.useRealTimers);

vi.mock("./gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("./gateway-rpc.js")>("./gateway-rpc.js");
  return { ...actual, callGatewayFromCli: mocks.callGatewayFromCli };
});

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.defaultRuntime,
}));

function resetGatewayMock() {
  callGatewayFromCli.mockClear().mockImplementation(defaultGatewayMock);
  for (const mock of Object.values(defaultRuntime)) {
    mock.mockClear();
  }
}

function stdoutText(): string {
  return defaultRuntime.writeStdout.mock.calls.map(([value]) => value).join("\n");
}

function expectRuntimeErrorContaining(text: string): void {
  expect(defaultRuntime.error.mock.calls.flat().join("\n")).toContain(text);
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Test helper lets each assertion ascribe expected RPC params.
function rpcParams<T>(method: string): T {
  return callGatewayFromCli.mock.calls.find(([name]) => name === method)?.[2] as T;
}

async function runCronCommand(args: string[]): Promise<void> {
  resetGatewayMock();
  await parse(args);
}

function parse(args: string[]) {
  const program = new Command().enablePositionalOptions().exitOverride();
  registerCronCli(program);
  return program.parseAsync(args, { from: "user" });
}

const CREATE = ["cron", "add", "--name", "job"];
const ADD = [...CREATE, "--cron", "* * * * *"];
const EDIT = ["cron", "edit", "job-1"];
const RUN_WAIT = ["cron", "run", "job-1", "--wait"];
const AGENT_ADD = [...ADD, "--message", "hello"];
const EVENT_ADD = [...ADD, "--system-event", "tick"];
const telegramOptions = {
  "--deliver": true,
  "--channel": "telegram",
  "--to": "-100123",
  "--thread-id": "42",
  "--account": "  coordinator  ",
} as const;
const telegramDelivery = {
  mode: "announce",
  channel: "telegram",
  to: "-100123",
  threadId: 42,
  accountId: "coordinator",
} as const;

async function add(...args: string[]): Promise<CronJobCreate> {
  await runCronCommand(["cron", "add", ...args]);
  return rpcParams("cron.add");
}

async function namedAdd(...args: string[]): Promise<CronJobCreate> {
  return add(...ADD.slice(2), ...args);
}
const addOptions = (options: Record<string, string | true>, ...positionals: string[]) =>
  add(...positionals, ...flags(options));
const editOptions = (options: Record<string, string | true>) => edit(...flags(options));

async function edit(...args: string[]): Promise<CronJobPatch> {
  await runCronCommand([...EDIT, ...args]);
  return rpcParams<{ patch: CronJobPatch }>("cron.update").patch;
}

async function expectCronCommandExit(args: string[]): Promise<void> {
  await expect(runCronCommand(args)).rejects.toMatchObject({ name: "ExitError", code: 1 });
}

const createCronJob = (id: string, name: string) => cronTestJob({ id, name });

function mockExistingJob(job: Partial<CronJob>): void {
  resetGatewayMock();
  callGatewayFromCli.mockImplementation(async (method: string, opts: unknown, params?: unknown) =>
    method === "cron.get"
      ? { ...createCronJob("job-1", "Existing"), ...job }
      : await defaultGatewayMock(method, opts, params),
  );
}

async function editSchedule(
  schedule: CronJob["schedule"],
  ...args: string[]
): Promise<CronJobPatch> {
  mockExistingJob({ schedule });
  await parse([...EDIT, ...args]);
  return rpcParams<{ patch: CronJobPatch }>("cron.update").patch;
}

function mockQueuedRun(...history: Array<Partial<CronRunLogEntry> | undefined>) {
  resetGatewayMock();
  callGatewayFromCli
    .mockResolvedValueOnce({ ok: true, enqueued: true, runId: "manual:job-1:123:0" })
    .mockImplementation(async () => ({ entries: history.splice(0, 1).filter(Boolean) }));
}

async function parseExit(args: string[]): Promise<number | undefined> {
  try {
    await parse(args);
    return undefined;
  } catch (error) {
    if (!(error instanceof ExitError)) {
      throw error;
    }
    return error.code;
  }
}

function flags(options: Record<string, string | true>): string[] {
  return Object.entries(options).flatMap(([flag, value]) =>
    value === true ? [flag] : [flag, value],
  );
}

function cronPage(
  jobs: CronJob[],
  offset = 0,
  total = jobs.length,
  deliveryPreviews?: Record<string, CronDeliveryPreview>,
) {
  const next = offset + jobs.length;
  return {
    jobs,
    snapshotRevision: "test-stable-cron-inventory",
    total,
    offset,
    limit: 200,
    hasMore: next < total,
    nextOffset: next < total ? next : null,
    deliveryPreviews,
  };
}

it("resolves Gateway options with leaf overrides", async () => {
  await runCronCommand([
    "automations",
    ...flags({ "--port": "65267", "--token": "parent-token" }),
    "create",
    ...AGENT_ADD.slice(2),
    ...flags({ "--port": "65268", "--token": "leaf-token" }),
  ]);
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    "cron.add",
    expect.objectContaining({ port: "65268", token: "leaf-token" }),
    expect.anything(),
  );
});

it.each([{ enqueued: true }, { ran: false }])("returns run exit status for %j", async (result) => {
  resetGatewayMock();
  callGatewayFromCli.mockResolvedValueOnce({ ok: true, ...result });
  expect(await parseExit(["cron", "run", "job-1"])).toBe("enqueued" in result ? 0 : 1);
  expect(defaultRuntime.error).not.toHaveBeenCalled();
});

it("waits for stored failed completion", async () => {
  mockQueuedRun({ status: "ok", completionStatus: "failed" });
  expect(await parseExit([...RUN_WAIT, "--wait-timeout", "1s", "--poll-interval", "1ms"])).toBe(1);
  expect(defaultRuntime.error).not.toHaveBeenCalled();
  expect(rpcParams("cron.runs")).toEqual({ id: "job-1", runId: "manual:job-1:123:0", limit: 1 });
  expect(JSON.parse(stdoutText())).toMatchObject({
    completed: true,
    status: "ok",
    completionStatus: "failed",
  });
  expect(callGatewayFromCli.mock.calls.some(([method]) => method === "cron.get")).toBe(false);
});

it("reduces each history RPC timeout after the system clock jumps backward", async () => {
  vi.useFakeTimers();
  const monotonicNow = performance.now.bind(performance);
  let monotonicSample = 0;
  vi.spyOn(performance, "now").mockImplementation(() => monotonicNow() + ++monotonicSample / 1_000);
  const startedAt = new Date("2026-07-27T12:00:00.000Z");
  vi.setSystemTime(startedAt);

  mockQueuedRun(undefined, { status: "ok", deliveryStatus: "not-requested" });
  const pendingRun = parseExit([...RUN_WAIT, "--wait-timeout", "100ms", "--poll-interval", "25ms"]);

  await vi.advanceTimersByTimeAsync(0);
  expect(callGatewayFromCli.mock.calls.filter(([method]) => method === "cron.runs")).toHaveLength(
    1,
  );
  vi.setSystemTime(new Date(startedAt.getTime() - 3_600_000));
  await vi.advanceTimersByTimeAsync(25);

  expect(await pendingRun).toBe(0);
  expect(defaultRuntime.error).not.toHaveBeenCalled();
  const pollTimeouts = callGatewayFromCli.mock.calls
    .filter(([method]) => method === "cron.runs")
    .map(([, options]) => Number((options as { timeout?: string }).timeout));

  expect(callGatewayFromCli.mock.calls[0]?.[1]).toMatchObject({ timeout: "600000" });
  expect(pollTimeouts).toHaveLength(2);
  expect(pollTimeouts.every(Number.isSafeInteger)).toBe(true);
  expect(pollTimeouts[0]).toBeLessThanOrEqual(100);
  expect(pollTimeouts[1]).toBeLessThanOrEqual(75);
  expect(pollTimeouts[1]).toBeLessThan(pollTimeouts[0] ?? 0);
});

it("reports the queued run ID only when the wait deadline limits a timed-out history poll", async () => {
  const timeout = new Error("gateway timeout after 1ms");
  mockQueuedRun();
  callGatewayFromCli.mockRejectedValueOnce(timeout);
  await expect(parse([...RUN_WAIT, "--wait-timeout", "1ms"])).rejects.toThrow(
    "timed out waiting for cron run manual:job-1:123:0",
  );

  mockQueuedRun();
  callGatewayFromCli.mockRejectedValueOnce(timeout);
  expect(await parseExit([...RUN_WAIT, "--timeout", "1"])).toBe(1);
  expectRuntimeErrorContaining(timeout.message);
});

it.each([
  [["--port", "65267"], "--port"],
  [["--port", "65267", "--password", "private-value"], "--port, --password"],
  [["--url", "wss://private-value@localhost", "--token", "private-value"], "--url, --token"],
  [["--token", "private-value"], "--token"],
  [["--password", "private-value"], "--password"],
  [["--url", " ", "--port", "65267", "--token", " "], "--port"],
] as const)("keeps the Gateway selection in the wait hint for %j", async (options, hint) => {
  mockQueuedRun();
  callGatewayFromCli.mockRejectedValueOnce(new Error("gateway timeout after 1ms"));
  const error = await parse([...RUN_WAIT, "--wait-timeout", "1ms", ...options]).catch(
    (err: unknown) => err,
  );
  const lines = formatCliFailureLines({ title: "CLI failure", error }).map(stripAnsi);
  expect(lines.join(" ")).toContain(`Reuse the same Gateway options: ${hint}.`);
  expect(JSON.stringify([lines, formatCliJsonFailure(error)])).not.toContain("private-value");
});

it("bounds oversized poll intervals by the wait timeout", async () => {
  vi.useFakeTimers();
  mockQueuedRun();
  const run = parse([
    ...RUN_WAIT,
    "--wait-timeout",
    "10ms",
    "--poll-interval",
    "999999999999999ms",
  ]).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(callGatewayFromCli.mock.calls.some(([method]) => method === "cron.runs")).toBe(true);
  await vi.advanceTimersByTimeAsync(10);
  const error = await run;
  expect(formatCliFailureLines({ title: "CLI failure", error }).map(stripAnsi)).toEqual([
    "OpenClaw stopped waiting, but didn’t cancel the automation run.",
    "To check the result on the same Gateway, use `openclaw automations runs` with the automation ID and `--run-id manual:job-1:123:0`.",
  ]);
  expect(formatCliJsonFailure(error)).toEqual({
    ok: false,
    error: { type: "cli_error", message: "timed out waiting for cron run manual:job-1:123:0" },
  });
});

it.each(["sleep", "completion"])("cancels cron wait during %s", async (phase) => {
  vi.useFakeTimers();
  resetGatewayMock();
  const scope = new AsyncWorkScope();
  const completed = { entries: [{ status: "ok", completionStatus: "succeeded" }] } as const;
  const read = createDeferredCore<typeof completed>();
  callGatewayFromCli.mockImplementation(async (method) => {
    if (method === "cron.run") {
      return { ok: true, enqueued: true, runId: "queued-run" };
    }
    return phase === "sleep" ? { entries: [] } : read.promise;
  });
  const running = scope.track(() => parse(RUN_WAIT));
  try {
    await vi.advanceTimersByTimeAsync(0);
    scope.beginClose(new DOMException("CLI stopping (SIGINT)", "AbortError"));
    if (phase === "completion") {
      read.resolve(completed);
    }
    await running;
    for (const output of [defaultRuntime.writeStdout, defaultRuntime.error, defaultRuntime.exit]) {
      expect(output).not.toHaveBeenCalled();
    }
    expect(callGatewayFromCli.mock.calls.filter(([method]) => method !== "cron.run")).toHaveLength(
      1,
    );
  } finally {
    read.resolve(completed);
    await scope.drain();
  }
});

it.each([
  ["rm", "cron.remove"],
  ["scratch", "cron.scratch.get"],
  ["runs", "cron.runs"],
])("preserves canonical lookup errors for %s", async (command, method) => {
  resetGatewayMock();
  callGatewayFromCli.mockRejectedValueOnce(
    Object.assign(new Error("gateway cron lookup failed"), {
      details: { code: "CRON_JOB_NOT_FOUND", jobId: "missing" },
    }),
  );
  await expect(parse(["cron", command, "missing"])).rejects.toMatchObject({
    name: "ExitError",
    code: 1,
  });
  expect(callGatewayFromCli.mock.calls[0]?.[0]).toBe(method);
  expectRuntimeErrorContaining(
    "OpenClaw couldn’t find the automation “missing”. Run `openclaw cron list --all` to see IDs for enabled and disabled automations.",
  );
});

it("composes run-history IDs, Gateway options, filters, and JSON output", async () => {
  await runCronCommand([
    "automations",
    ...flags({ "--port": "65267" }),
    "runs",
    "job-1",
    ...flags({ "--id": "job-1", "--limit": "5", "--run-id": "run-1", "--json": true }),
  ]);
  const call = callGatewayFromCli.mock.calls.find(([method]) => method === "cron.runs");
  expect(call?.[1]).toMatchObject({ port: "65267" });
  expect(call?.[2]).toEqual({ id: "job-1", runId: "run-1", limit: 5 });
  expect(defaultRuntime.writeJson).toHaveBeenCalledOnce();
});

it("lists jobs with normalized agent filter", async () => {
  await runCronCommand(["cron", "list", "--agent", " Ops "]);
  expect(rpcParams("cron.list")).toEqual({
    includeDisabled: false,
    agentId: "ops",
    limit: 200,
    offset: 0,
  });
});

it("paginates cron show lookups", async () => {
  resetGatewayMock();
  callGatewayFromCli.mockImplementation(
    async (method: string, _opts: unknown, params?: unknown) => {
      if (method === "cron.list") {
        const offset = (params as { offset?: number }).offset ?? 0;
        if (offset === 0) {
          return cronPage(
            Array.from({ length: 200 }, (_, index) =>
              createCronJob(`first-page-${index}`, `First Page ${index}`),
            ),
            0,
            201,
          );
        }
        const targetJob = createCronJob("target-job", "Target Job");
        targetJob.state.lastDiagnosticSummary = "exec stderr tail";
        return cronPage([targetJob], 200, 201, {
          "target-job": {
            label: "announce -> telegram:-100",
            detail: "resolved from last, main session",
          },
        });
      }
      return { ok: true, params };
    },
  );

  await parse(["cron", "show", "Target Job"]);

  const listParams = callGatewayFromCli.mock.calls
    .filter((call) => call[0] === "cron.list")
    .map((call) => call[2]);
  expect(listParams).toEqual([
    { includeDisabled: true, limit: 200, offset: 0 },
    { includeDisabled: true, limit: 200, offset: 200 },
  ]);
  expect(defaultRuntime.log).toHaveBeenCalledWith("id: target-job");
  expect(defaultRuntime.log).toHaveBeenCalledWith(
    "delivery: announce -> telegram:-100 (resolved from last, main session)",
  );
  expect(defaultRuntime.log).toHaveBeenCalledWith("diagnostic: exec stderr tail");
});

it.each([false, true])(
  "renders cron show without state (missing payload: %s)",
  async (missingPayload) => {
    mockExistingJob({ state: undefined, ...(missingPayload ? { payload: undefined } : {}) });
    await parse(["cron", "show", "job-1"]);
    expect(defaultRuntime.log.mock.calls).toEqual(
      expect.arrayContaining(
        ["id: job-1", "next: -", "last: -", "status: idle", "last error: -", "diagnostic: -"].map(
          (line) => [line],
        ),
      ),
    );
    expect(defaultRuntime.error).not.toHaveBeenCalled();
  },
);

it("keeps the ambiguous cron show name error when a matching row has no schedule", async () => {
  resetGatewayMock();
  callGatewayFromCli.mockImplementation(async (method: string) =>
    method === "cron.list"
      ? {
          ...cronPage([]),
          total: 2,
          jobs: [
            { id: "broken", name: "Duplicate", enabled: true },
            createCronJob("second", "Duplicate"),
          ],
        }
      : undefined,
  );

  await expect(parse(["cron", "show", "Duplicate"])).rejects.toMatchObject({
    name: "ExitError",
    code: 1,
  });
  expectRuntimeErrorContaining("Multiple automations match this name.");
});

it("keeps both legacy wake modes and leaves unrelated edits alone", async () => {
  expect((await namedAdd("--system-event", "tick")).wakeMode).toBe("now");
  expect((await namedAdd("--system-event", "tick", "--wake", "next-heartbeat")).wakeMode).toBe(
    "next-heartbeat",
  );
  expect(await edit("--wake", "now")).toMatchObject({ wakeMode: "now" });
  expect(await edit("--name", "renamed")).not.toHaveProperty("wakeMode");
});

it("creates a configured agent job from a positional cron schedule and prompt", async () => {
  const params = await addOptions(
    {
      "--name": "job",
      "--agent": " Ops ",
      "--session": "SESSION:agent:ops:telegram:group:-100123:topic:42",
      "--model": "  opus  ",
      "--thinking": "  low  ",
      "--light-context": true,
      "--fallbacks": "openrouter/gpt-4.1-mini openai/gpt-5",
      "--tools": "read write",
      "--timeout-seconds": "0",
      "--stagger": "45s",
      ...telegramOptions,
      "--thread-id": " 42 ",
    },
    "0 2 * * *",
    "    code\r\n    line\r\n",
  );
  expect(params).toMatchObject({
    name: "job",
    agentId: "ops",
    sessionTarget: "session:agent:ops:telegram:group:-100123:topic:42",
    schedule: { kind: "cron", expr: "0 2 * * *", staggerMs: 45_000 },
    payload: {
      kind: "agentTurn",
      message: "    code\r\n    line\r\n",
      model: "opus",
      thinking: "low",
      lightContext: true,
      fallbacks: ["openrouter/gpt-4.1-mini", "openai/gpt-5"],
      timeoutSeconds: 0,
      toolsAllow: ["read", "write"],
    },
    delivery: telegramDelivery,
  });
  expect(defaultRuntime.error).not.toHaveBeenCalled();
});

it("prints an edit warning separately from the saved job JSON", async () => {
  resetGatewayMock();
  const warning = "Some waiting webhook notices may not be delivered.";
  callGatewayFromCli.mockImplementation(async (method: string, opts: unknown, params?: unknown) =>
    method === "cron.update" ? { id: "job-1", warning } : defaultGatewayMock(method, opts, params),
  );
  await parse([...EDIT, "--at", "+30m"]);
  expectRuntimeErrorContaining(warning);
  expect(JSON.parse(stdoutText())).toEqual({ id: "job-1" });
});

it("keeps the default-agent warning off JSON stdout and preserves an empty tool grant", async () => {
  const params = await namedAdd("--message", "    code\r\n    line\r\n", "--tools", "", "--json");
  expect(params).toMatchObject({
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "    code\r\n    line\r\n", toolsAllow: [] },
  });
  expect(params.payload).toHaveProperty("timeoutSeconds", undefined);
  expectRuntimeErrorContaining("No --agent specified");
  expectRuntimeErrorContaining("configured default agent");
  expect(stdoutText()).not.toContain("No --agent specified");
  expect(JSON.parse(stdoutText())).toMatchObject({
    ok: true,
    params: { name: "job", payload: { message: "    code\r\n    line\r\n" } },
  });
});

const declaredJob = {
  id: "job-1",
  name: "first",
  description: "old text",
  sessionTarget: "isolated",
  sessionKey: "agent:main:one",
  wakeMode: "now",
};

async function addDeclared(
  result: Record<string, unknown>,
  ...args: string[]
): Promise<{ stdout: string; stderr: string }> {
  resetGatewayMock();
  callGatewayFromCli.mockImplementation(async (method: string, opts: unknown, params?: unknown) =>
    method === "cron.add" ? result : defaultGatewayMock(method, opts, params),
  );
  await parse([
    "cron",
    "add",
    "--declaration-key",
    "repro",
    "--cron",
    "0 0 2 2 *",
    "--agent",
    "main",
    "--message",
    "new message",
    "--no-deliver",
    "--json",
    ...args,
  ]);
  return { stdout: stdoutText(), stderr: defaultRuntime.error.mock.calls.flat().join("\n") };
}

function expectReadableWithoutValues(stderr: string, values: string[]) {
  expect(redactSensitiveText(stderr)).toBe(stderr);
  for (const value of values) {
    expect(stderr).not.toContain(value);
  }
}

it("warns when a keyed add leaves explicit options on the existing job unapplied", async () => {
  const result = { created: false, updated: true, job: declaredJob };
  const { stdout, stderr } = await addDeclared(
    result,
    "--name",
    "second",
    "--description",
    "new text",
    "--session",
    "session:other",
    "--session-key",
    "agent:main:two",
    "--wake",
    "next-heartbeat",
  );
  expect(JSON.parse(stdout)).toEqual(result);
  expect(stderr).toBe(
    "--declaration-key matched an existing job and kept its stored --name, --description, --session, --session-key, --wake. " +
      "To apply them, run openclaw automations edit with the job id as one argument, plus: " +
      "--name with the value you passed to this add; --description with the value you passed to this add; " +
      "--session with the value you passed to this add; --session-key with the value you passed to this add; --wake next-heartbeat. " +
      "Job id (also job.id in the JSON output): job-1",
  );
  expectReadableWithoutValues(stderr, ["second", "new text", "session:other", "agent:main:two"]);
});

it.each([
  { created: false, updated: false, job: { ...declaredJob, wakeMode: "next-heartbeat" } },
  { created: true, job: { ...declaredJob, name: "second" } },
])("does not warn for matching, omitted or newly created keyed options (%j)", async (result) => {
  const { stderr } = await addDeclared(result, "--name", "first", "--session", "isolated");
  expect(stderr).not.toContain("--declaration-key matched");
});

it.each([
  { args: ["--session-key", "agent:main:one"], kept: "kept its stored --session." },
  { args: [], kept: undefined },
])("compares keyed --session current as the Gateway resolves it (%j)", async ({ args, kept }) => {
  const { stderr } = await addDeclared(
    { created: false, updated: true, job: declaredJob },
    "--name",
    "first",
    "--session",
    "current",
    ...args,
  );
  if (kept) {
    expect(stderr).toContain(kept);
  } else {
    expect(stderr).not.toContain("--declaration-key matched");
  }
});

it.each([
  { job: declaredJob, warning: "kept its stored --description." },
  { job: { ...declaredJob, description: undefined }, warning: undefined },
])(
  "compares an explicitly blank keyed --description with the stored one (%j)",
  async ({ job, warning }) => {
    const { stderr } = await addDeclared(
      { created: false, updated: true, job },
      "--name",
      "first",
      "--description",
      "",
    );
    if (warning) {
      expect(stderr).toContain(warning);
      expect(stderr).toContain("plus: --description=.");
    } else {
      expect(stderr).not.toContain("--declaration-key matched");
    }
  },
);

it("names the resolved session target for keyless --session current", async () => {
  const { stderr } = await addDeclared(
    {
      created: false,
      updated: true,
      job: { ...declaredJob, sessionTarget: "current", sessionKey: undefined },
    },
    "--name",
    "first",
    "--session",
    "current",
  );
  expect(stderr).toContain("kept its stored --session.");
  expect(stderr).toContain("plus: --session isolated.");
});

it("keeps the profile hint on the edit command", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  try {
    const { stderr } = await addDeclared(
      { created: false, updated: true, job: declaredJob },
      "--name",
      "second",
    );
    expect(stderr).toContain(
      "run openclaw --profile work automations edit with the job id as one argument",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  {
    args: ["--port", "19100", "--token", "fixture-secret-token"],
    values: ["19100", "fixture-secret-token"],
    repeat: "Also pass the same Gateway options you passed to this add: --port, --token.",
  },
  {
    args: [
      "--url",
      "ws://gateway.invalid:19100/?token=fixture-secret-token",
      "--password",
      "fixture-secret-password",
    ],
    values: ["gateway.invalid", "fixture-secret-token", "fixture-secret-password"],
    repeat: "Also pass the same Gateway options you passed to this add: --url, --password.",
  },
])(
  "points the edit at the Gateway that handled the keyed add without echoing its options (%j)",
  async ({ args, values, repeat }) => {
    const { stderr } = await addDeclared(
      { created: false, updated: true, job: declaredJob },
      "--name",
      "second",
      ...args,
    );
    expect(stderr).toContain(repeat);
    expectReadableWithoutValues(stderr, values);
  },
);

const DYNAMIC = " with the value you passed to this add";

const keyedStoredJob = cronTestJob({
  id: "daily report",
  declarationKey: "repro",
  name: "first",
  description: "old text",
  sessionTarget: "isolated",
  sessionKey: "agent:main:one",
  wakeMode: "next-heartbeat",
  payload: { kind: "agentTurn", message: "old message" },
  delivery: { mode: "none" },
});

it.each([
  {
    add: ["--name", " second "],
    value: " second ",
    fields: ["name"],
    instruction: `--name${DYNAMIC}`,
  },
  { add: ["second"], value: "second", fields: ["name"], instruction: `--name${DYNAMIC}` },
  {
    add: ["--description", " new text "],
    value: " new text ",
    fields: ["description"],
    instruction: `--description${DYNAMIC}`,
  },
  { add: ["--description="], fields: ["description"], instruction: "--description=" },
  { add: ["--description", "   "], fields: ["description"], instruction: "--description=" },
  { add: ["--session", " MAIN "], fields: ["sessionTarget"], instruction: "--session main" },
  {
    add: ["--session", "isolated"],
    stored: { sessionTarget: "current" },
    fields: ["sessionTarget"],
    instruction: "--session isolated",
  },
  {
    add: ["--session", "current", "--session-key", "agent:main:one"],
    fields: ["sessionTarget", "sessionKey"],
    instruction: "--session current",
  },
  {
    add: ["--session", "session: other "],
    value: "session: other ",
    fields: ["sessionTarget"],
    instruction: `--session${DYNAMIC}`,
  },
  {
    add: ["--session-key", " agent:main:two "],
    value: " agent:main:two ",
    fields: ["sessionKey"],
    instruction: `--session-key${DYNAMIC}`,
  },
  { add: ["--session-key="], fields: ["sessionKey"], instruction: "--clear-session-key" },
  {
    add: ["--wake", " next-heartbeat "],
    stored: { wakeMode: "now" },
    fields: ["wakeMode"],
    instruction: "--wake next-heartbeat",
  },
  { add: ["--wake", "now"], fields: ["wakeMode"], instruction: "--wake now" },
  {
    add: ["--session", "current", "--session-key", "agent:main:two"],
    stored: { sessionTarget: "current" },
    value: "agent:main:two",
    fields: ["sessionKey"],
    instruction: `--session-key${DYNAMIC}`,
  },
  {
    add: ["--delete-after-run"],
    stored: { deleteAfterRun: false },
    fields: ["deleteAfterRun"],
    instruction: "--delete-after-run",
  },
  {
    add: ["--keep-after-run"],
    stored: { deleteAfterRun: true },
    fields: ["deleteAfterRun"],
    instruction: "--keep-after-run",
  },
] as Array<{
  add: string[];
  value?: string;
  stored?: Partial<CronJob>;
  fields: Array<
    "name" | "description" | "sessionTarget" | "sessionKey" | "wakeMode" | "deleteAfterRun"
  >;
  instruction: string;
}>)(
  "keyed add guidance $add leads edit to the value add would store",
  async ({ add: addArgs, value, stored, fields, instruction }) => {
    const job = { ...keyedStoredJob, ...stored };
    const nameArgs =
      addArgs.includes("--name") || addArgs[0] === "second" ? [] : ["--name", "first"];
    const { stdout, stderr } = await addDeclared(
      { created: false, updated: true, job },
      ...nameArgs,
      ...addArgs,
    );
    expect(JSON.parse(stdout)).toMatchObject({ created: false, job: { id: "daily report" } });
    if (fields.includes("deleteAfterRun")) {
      expect(stderr).toContain(`kept its stored ${instruction}.`);
    }
    expect(stderr).toContain(`plus: ${instruction}.`);
    expect(stderr.endsWith("Job id (also job.id in the JSON output): daily report")).toBe(true);
    expect(stderr).not.toContain("edit daily report");

    const addParams = rpcParams<CronJobCreate>("cron.add");
    const created = createJob(
      { deps: { nowMs: () => Date.now() } },
      normalizeCronJobInput(addParams, { applyDefaults: true }) as CronJobCreate,
    );

    const editArgs = instruction.endsWith(DYNAMIC)
      ? [instruction.slice(0, -DYNAMIC.length), value ?? ""]
      : instruction.split(" ");
    resetGatewayMock();
    callGatewayFromCli.mockImplementation(
      async (method: string, opts: unknown, params?: unknown) =>
        method === "cron.get" ? job : defaultGatewayMock(method, opts, params),
    );
    await parse(["cron", "edit", job.id, ...editArgs]);
    const update = rpcParams<{ id: string; patch: CronJobPatch }>("cron.update");
    expect(update.id).toBe("daily report");
    const edited = structuredClone(job);
    applyJobPatch(edited, normalizeCronJobPatch(update.patch) ?? {});
    for (const field of fields) {
      expect(edited[field]).toEqual(created[field]);
    }
  },
);

it("tells edit to take a hyphen-leading job id after --", async () => {
  const job = { ...keyedStoredJob, id: "--help me" };
  const { stderr } = await addDeclared(
    { created: false, updated: true, job },
    "--name",
    "first",
    "--wake",
    "now",
  );
  expect(stderr).toContain(
    "run openclaw automations edit with --wake now, then -- and the job id as one argument, since it starts with a hyphen.",
  );
  expect(stderr.endsWith("Job id (also job.id in the JSON output): --help me")).toBe(true);

  resetGatewayMock();
  callGatewayFromCli.mockImplementation(async (method: string, opts: unknown, params?: unknown) =>
    method === "cron.get" ? job : defaultGatewayMock(method, opts, params),
  );
  await parse(["cron", "edit", "--wake", "now", "--", job.id]);
  expect(rpcParams<{ id: string; patch: CronJobPatch }>("cron.update")).toEqual({
    id: "--help me",
    patch: { wakeMode: "now" },
  });
});

it("refers to JSON when the terminal would display a different job id", async () => {
  const { stdout, stderr } = await addDeclared(
    { created: false, updated: true, job: { ...keyedStoredJob, id: "daily\u001b[2J report" } },
    "--name",
    "second",
  );
  expect(JSON.parse(stdout)).toMatchObject({ job: { id: "daily\u001b[2J report" } });
  expect(stderr).not.toContain("daily");
  expect(stderr.endsWith("The job id is job.id in the JSON output.")).toBe(true);
});

it.each(["", "   "])("guides an explicit current session key clear (%j)", async (key) => {
  const { stderr } = await addDeclared(
    { created: false, job: { ...keyedStoredJob, sessionTarget: "current" } },
    "--name",
    "first",
    "--session",
    "current",
    `--session-key=${key}`,
  );
  expect(stderr).toContain("plus: --session isolated; --clear-session-key.");
});

it.each([
  { args: [], stored: { sessionTarget: "current" } },
  { args: ["--session", "current"], stored: { sessionTarget: "current" } },
  {
    args: ["--session", "current", "--session-key", "agent:main:one"],
    stored: { sessionTarget: "current" },
  },
  { args: ["--keep-after-run"], stored: { deleteAfterRun: undefined } },
  { args: ["--delete-after-run"], stored: { deleteAfterRun: true } },
  { args: [], stored: { deleteAfterRun: true } },
  { args: ["--wake", "now"], stored: { wakeMode: "now" } },
  { args: ["--session-key="], stored: { sessionKey: undefined } },
  { args: [], stored: {} },
] as Array<{ args: string[]; stored: Partial<CronJob> }>)(
  "stays quiet when keyed option $args matches, is blank on both sides, or is omitted",
  async ({ args, stored }) => {
    const { stderr } = await addDeclared(
      { created: false, updated: true, job: { ...keyedStoredJob, ...stored } },
      "--name",
      "first",
      ...args,
    );
    expect(stderr).not.toContain("--declaration-key matched");
  },
);

it("creates a one-shot webhook system event with an explicit keep policy", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
  const params = await addOptions(
    {
      "--at": "+30m",
      "--system-event": "hi",
      "--webhook": " https://example.invalid/openclaw ",
      "--keep-after-run": true,
      "--lifetime": "lasting",
    },
    "Reminder",
  );
  expect(params).toMatchObject({
    name: "Reminder",
    lifetime: "lasting",
    sessionTarget: "main",
    deleteAfterRun: false,
    schedule: { kind: "at", at: "2026-05-25T00:30:00.000Z" },
    payload: { kind: "systemEvent", text: "hi" },
  });
  expect(params.delivery).toEqual({
    mode: "webhook",
    to: "https://example.invalid/openclaw",
    channel: undefined,
    threadId: undefined,
    accountId: undefined,
    bestEffort: undefined,
  });
  expect(defaultRuntime.error).not.toHaveBeenCalled();
});

it("leaves main messages without delivery unless requested", async () => {
  const job = await namedAdd("--session", "main", "--message", "report");
  expect(job.delivery).toBeUndefined();
});

it.each([
  ["announce", []],
  ["none", ["--no-deliver"]],
  ["webhook", ["--webhook", "https://example.invalid/hook"]],
] as const)("uses %s for best-effort main messages with %j", async (mode, args) => {
  const job = await namedAdd(
    "--session",
    "main",
    "--message",
    "report",
    "--best-effort-deliver",
    ...args,
  );
  expect(job.delivery).toEqual(expect.objectContaining({ mode, bestEffort: true }));
});

it("creates exact system events with a tool allowlist", async () => {
  expect(
    await namedAdd("--system-event", "tick", "--exact", "--tools", "read,write"),
  ).toMatchObject({
    sessionTarget: "main",
    schedule: { kind: "cron", staggerMs: 0 },
    payload: { kind: "systemEvent", text: "tick", toolsAllow: ["read", "write"] },
  });
});

it("keeps invalid add target/payload guidance in JSON mode before RPC", async () => {
  const argv = process.argv;
  const args = [
    ...CREATE,
    ...flags({
      "--at": "+3m",
      "--session": "current",
      "--system-event": "resume",
      "--json": true,
    }),
  ];
  process.argv = [...argv.slice(0, 2), ...args];
  try {
    const failure = await runCronCommand(args).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExpectedCliError);
    expect(formatCliJsonFailure(failure)).toEqual({
      ok: false,
      error: {
        type: "cli_error",
        message:
          'cron sessionTarget "current" cannot run systemEvent: systemEvent only runs in the main session; for sessionTarget "current" use payload {kind:"agentTurn",message}',
      },
    });
    expect(callGatewayFromCli).not.toHaveBeenCalled();
  } finally {
    process.argv = argv;
  }
});

it("accepts a positional every interval without delivery", async () => {
  expect(await add("every 1h", "summary", "--name", "job", "--no-deliver")).toMatchObject({
    schedule: { kind: "every", everyMs: 3_600_000 },
    payload: { kind: "agentTurn", message: "summary" },
    delivery: { mode: "none" },
  });
});

function answerSystemInfo(answer: () => unknown) {
  callGatewayFromCli.mockImplementation(async (method: string, opts: unknown, params?: unknown) =>
    method === "system.info" ? answer() : defaultGatewayMock(method, opts, params),
  );
}

it.each(["add", "edit"])("%s uses the Gateway shell", async (mode) => {
  for (const [platform, flag, input, argv] of [
    ["linux", "--command", "echo ok", ["sh", "-lc", "echo ok"]],
    ["win32", "--command", "echo ok", ["cmd.exe", "/d", "/s", "/c", "echo ok"]],
    ["win32", "--command-argv", '["sh","-c","echo ok"]', ["sh", "-c", "echo ok"]],
  ] as const) {
    resetGatewayMock();
    answerSystemInfo(() => ({ platform }));
    await parse([
      ...(mode === "add" ? [...CREATE, "--every", "10m"] : EDIT),
      ...flags({
        [flag]: input,
        "--command-cwd": "/srv/app",
        "--command-env": "FOO=bar",
        "--timeout-seconds": "0",
        "--no-output-timeout-seconds": "5",
        "--output-max-bytes": "4096",
        "--tools": "read write",
        "--no-deliver": true,
      }),
    ]);
    const params = rpcParams<{ payload?: unknown; patch?: CronJobPatch }>(
      `cron.${mode === "add" ? "add" : "update"}`,
    );
    expect(params.payload ?? params.patch?.payload).toMatchObject({
      kind: "command",
      argv,
      cwd: "/srv/app",
      env: { FOO: "bar" },
      timeoutSeconds: 0,
      noOutputTimeoutSeconds: 5,
      outputMaxBytes: 4096,
      toolsAllow: ["read", "write"],
    });
    if (flag === "--command-argv") {
      expect(callGatewayFromCli.mock.calls.some(([method]) => method === "system.info")).toBe(
        false,
      );
    }
    expect(defaultRuntime.error).not.toHaveBeenCalled();
  }
});

it.each([undefined, {}])("requires a Gateway platform (%j)", async (info) => {
  resetGatewayMock();
  answerSystemInfo(() => {
    if (info) {
      return info;
    }
    throw new GatewayClientRequestError({
      code: "INVALID_REQUEST",
      message: "unknown method: system.info",
    });
  });
  await expect(parse([...CREATE, "--every", "10m", "--command", "echo ok"])).rejects.toMatchObject({
    name: "ExitError",
    code: 1,
  });
  expectRuntimeErrorContaining("--command-argv");
  expect(rpcParams("cron.add")).toBeUndefined();
});

it("creates stream schedules from exact argv flags", async () => {
  expect(
    await addOptions({
      "--name": "events",
      "--stream-command": '["node","events.mjs"]',
      "--stream-cwd": "/srv/app",
      "--stream-mode": "match",
      "--stream-match": "^ready:",
      "--stream-batch-ms": "100",
      "--stream-max-batch-bytes": "2048",
      "--message": "handle events",
      "--session": "isolated",
    }),
  ).toHaveProperty("schedule", {
    kind: "stream",
    command: ["node", "events.mjs"],
    cwd: "/srv/app",
    mode: "match",
    match: "^ready:",
    batchMs: 100,
    maxBatchBytes: 2_048,
  });
});

it("updates configured agent payload fields", async () => {
  const patch = await editOptions({
    "--message": "hello",
    "--model": "  opus  ",
    "--thinking": "  high  ",
    "--fallbacks": "openrouter/gpt-4.1-mini,openai/gpt-5",
    "--tools": "exec read write",
    "--light-context": true,
    "--timeout-seconds": "0",
  });
  expect(patch.payload).toEqual({
    kind: "agentTurn",
    message: "hello",
    model: "opus",
    thinking: "high",
    fallbacks: ["openrouter/gpt-4.1-mini", "openai/gpt-5"],
    toolsAllow: ["exec", "read", "write"],
    lightContext: true,
    timeoutSeconds: 0,
  });
  expect(patch).not.toHaveProperty("delivery");
});

it.each([
  ["marks a job as temporary", ["--lifetime", "temporary"], { lifetime: "temporary" }],
  [
    "sets agent routing",
    ["--agent", " Ops ", "--session", "SESSION:Project-Alpha"],
    { agentId: "ops", sessionTarget: "session:Project-Alpha" },
  ],
  ["clears agent routing", ["--clear-agent"], { agentId: null }],
  [
    "retargets Telegram delivery without replacing the payload",
    flags(telegramOptions),
    { delivery: telegramDelivery },
  ],
  ["disables delivery", ["--no-deliver"], { delivery: { mode: "none" } }],
  [
    "sets webhook delivery",
    ["--webhook", " https://example.invalid/cron ", "--best-effort-deliver"],
    { delivery: { mode: "webhook", to: "https://example.invalid/cron", bestEffort: true } },
  ],
  [
    "implies announcement when enabling best-effort on a message edit",
    ["--message", "hello", "--best-effort-deliver"],
    {
      payload: { kind: "agentTurn", message: "hello" },
      delivery: { mode: "announce", bestEffort: true },
    },
  ],
  [
    "patches failure-alert settings",
    flags({
      "--failure-alert-after": "3",
      "--failure-alert-cooldown": "1h",
      "--failure-alert-channel": "telegram",
      "--failure-alert-to": "19098680",
      "--failure-alert-thread-id": "42",
      "--failure-alert-mode": "webhook",
      "--failure-alert-account-id": "bot-a",
      "--failure-alert-include-skipped": true,
    }),
    {
      failureAlert: {
        after: 3,
        cooldownMs: 3_600_000,
        channel: "telegram",
        to: "19098680",
        threadId: "42",
        mode: "webhook",
        accountId: "bot-a",
        includeSkipped: true,
      },
    },
  ],
  ["disables failure alerts", ["--no-failure-alert"], { failureAlert: false }],
  [
    "converts to a zoned one-shot with keep-after-run",
    ["--at", "+002027-01-15T12:00:00", "--tz", "America/New_York", "--keep-after-run"],
    { schedule: { kind: "at", at: "2027-01-15T17:00:00.000Z" }, deleteAfterRun: false },
  ],
] satisfies Array<[string, string[], Record<string, unknown>]>)(
  "%s",
  async (_name, args, expected) => {
    expect(await edit(...args)).toEqual(expected);
  },
);

it("normalizes offset one-shot creation independently of timezone", async () => {
  const params = await addOptions({
    "--name": "job",
    "--at": "+002027-01-15T12:00:00+02:00",
    "--message": "hello",
    "--tz": "America/New_York",
  });
  expect(params.schedule).toEqual({ kind: "at", at: "2027-01-15T10:00:00.000Z" });
});

it("replaces a cron expression and stagger while retaining its timezone", async () => {
  expect(
    await editSchedule(
      { kind: "cron", expr: "0 */2 * * *", tz: "UTC", staggerMs: 300_000 },
      "--cron",
      "0 * * * *",
      "--stagger",
      "30s",
    ),
  ).toEqual({ schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 30_000 } });
});

it.each([
  { args: [], cwd: "/srv/project" },
  { args: ["--on-exit-cwd", "/srv/other"], cwd: "/srv/other" },
])("replaces an on-exit command with cwd $cwd from $args", async ({ args, cwd }) => {
  expect(
    await editSchedule(
      { kind: "on-exit", command: "./watch.sh", cwd: "/srv/project" },
      "--on-exit",
      "./watch-v2.sh",
      ...args,
    ),
  ).toEqual({ schedule: { kind: "on-exit", command: "./watch-v2.sh", cwd } });
});

it.each([
  { args: ["--stream-match", "^updated:"], match: "^updated:" },
  { args: ["--stream-mode", "match"], match: "^ready:" },
])("merges stream replacement metadata $args", async ({ args, match }) => {
  expect(
    await editSchedule(
      { kind: "stream", command: ["node", "events.mjs"], mode: "match", match: "^ready:" },
      "--stream-command",
      '["node","replacement.mjs"]',
      ...args,
    ),
  ).toMatchObject({
    schedule: { kind: "stream", command: ["node", "replacement.mjs"], mode: "match", match },
  });
});

it("applies exact mode without replacing the cron expression", async () => {
  expect(
    await editSchedule(
      { kind: "cron", expr: "0 */2 * * *", tz: "UTC", staggerMs: 300_000 },
      "--exact",
    ),
  ).toEqual({ schedule: { kind: "cron", expr: "0 */2 * * *", tz: "UTC", staggerMs: 0 } });
  expect(rpcParams("cron.get")).toEqual({ id: "job-1" });
  expect(callGatewayFromCli.mock.calls.some(([method]) => method === "cron.list")).toBe(false);
});

it("rejects exact mode for stored non-cron schedules", async () => {
  mockExistingJob({ schedule: { kind: "every", everyMs: 60_000 } });
  await expect(parse([...EDIT, "--exact"])).rejects.toMatchObject({ name: "ExitError", code: 1 });
  expectRuntimeErrorContaining("Current job is not a cron schedule");
});

it.each([
  [[...AGENT_ADD, "--script", "   "], "--script must not be blank"],
  [[...AGENT_ADD, "--webhook", "not-a-url"], "--webhook must be a valid http(s) URL"],
  [
    ["cron", "create", "0 2 * * *", "    code\n", "--name", "job", "--message", "code"],
    "Pass the automation message either positionally or with --message",
  ],
  [
    [...ADD, "Positional", "--system-event", "tick"],
    "Pass the automation name either positionally or with --name",
  ],
  [
    [...AGENT_ADD, "--webhook", "https://example.invalid/cron", "--to", "channel:C123"],
    "--webhook cannot be combined with chat delivery options",
  ],
  [[...AGENT_ADD, "--command", "echo ok"], "Choose exactly one payload"],
  [
    [...ADD, "--session", "main", "--system-event", "tick", "--thread-id", "42"],
    "require an agentTurn job or a non-main command or script job with delivery",
  ],
  [[...AGENT_ADD, "--thread-id", "topic-42"], "--thread-id must be a positive integer"],
  [
    [...CREATE, "--every", "10m", "--command-argv", '["true"]', "--command-env", "FOO"],
    "--command-env must be NAME=VALUE",
  ],
  [[...AGENT_ADD, "--agent", "客服"], "openclaw agents list"],
  [[...AGENT_ADD, "--agent", "   "], "--agent must not be blank"],
  [[...EDIT, "--agent", "support 客服"], "openclaw agents list"],
  [[...EDIT, "--agent", "客服"], "openclaw agents list"],
  [["automations", "list", "--agent", "客服"], "openclaw agents list"],
  [["cron", "list", "--agent", "   "], "--agent must not be blank"],
  [["cron", "runs", "--id", "job-1", "--run-id", "   "], "--run-id must not be blank"],
  [
    ["cron", "runs", "job-1", "--id", "job-2"],
    'Conflicting job ids: positional "job-1" and --id "job-2".',
  ],
  [["cron", "show", "   "], "Missing job id"],
  [["cron", "run", "job-1", "--wait", "--poll-interval", "0ms"], "invalid --poll-interval"],
  [[...EVENT_ADD, "--stagger", "1m", "--exact"], "Choose either --stagger or --exact"],
  [[...CREATE, "--at", "2031-01-05T09:00", "--tz", "", "--message", "hi"], "Invalid --tz"],
  [[...EDIT, "--at", "2031-01-05T09:00", "--tz", "   "], "Invalid --tz"],
  [
    [...CREATE, "--every", "10m", "--stagger", "30s", "--system-event", "tick"],
    "--stagger/--exact are only valid for cron schedules",
  ],
  [
    [...CREATE, "--every", "10m", "--tz", "UTC", "--system-event", "tick"],
    "--tz is only valid with --cron or offset-less --at",
  ],
  [
    [
      ...CREATE,
      ...flags({
        "--at": "2027-09-04T24:00:00",
        "--tz": "America/Santiago",
        "--message": "hello",
      }),
    ],
    "OpenClaw couldn’t use that run time.",
  ],
  [
    [...EDIT, "--webhook", "https://example.invalid/cron", "--announce"],
    "Choose at most one of --announce, --no-deliver, or --webhook",
  ],
  [[...EDIT, "--failure-alert-after", "3x"], "Invalid --failure-alert-after"],
  [
    [...EDIT, "--failure-alert-include-skipped", "--failure-alert-exclude-skipped"],
    "Use either --failure-alert-include-skipped",
  ],
])("rejects %j before Gateway access", async (args, error) => {
  await expectCronCommandExit(args);
  expectRuntimeErrorContaining(error);
  expect(callGatewayFromCli).not.toHaveBeenCalled();
});
