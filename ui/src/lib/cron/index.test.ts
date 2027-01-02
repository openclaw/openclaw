// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  validateCronAddParams,
  validateCronUpdateParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../../test/helpers/record.js";
import type { CronJob, CronJobsListResult } from "../../api/types.ts";
import { parseCronDurationMs } from "../../lib/cron/decimal.ts";
import {
  addCronJob,
  getCronFeedback,
  makeCronStandalone,
  toggleCronJob,
  loadCronJobsPage,
  loadCronStatus,
  removeCronJob,
  startCronEdit,
  startCronClone,
} from "../../lib/cron/index.ts";
import type { CronState } from "../../lib/cron/types.ts";
import { scheduleKindPatch } from "../../pages/cron/schedule-sentence.ts";
import {
  DEFAULT_CRON_FORM,
  createCronJob,
  cronJobsListResponse as jobsPage,
} from "../../test-helpers/cron.ts";
import { createMethodRequest, createStateWithRequest as createState } from "./cron.test-support.ts";

function requestFor(jobId: string, options: { existing?: boolean } = {}) {
  const existingJob = createCronJob(jobId, "Existing job");
  const jobs = options.existing ? [existingJob] : [];
  return createMethodRequest({
    "cron.add": { job: { id: jobId } },
    "cron.update": existingJob,
    "cron.list": jobsPage(jobs),
    "cron.status": { enabled: true, jobs: jobs.length, nextWakeAtMs: null },
  });
}

function newJob(jobId: string, form: Partial<CronState["cronForm"]> = {}) {
  const request = requestFor(jobId);
  const state = createState(request);
  state.cronForm = { ...DEFAULT_CRON_FORM, name: jobId, payloadText: "run", ...form };
  const submit = async () => {
    const result = await addCronJob(state);
    return { call: sent(request), result };
  };
  return { request, state, submit };
}

it.each(["imperative", "declarative"] as const)(
  "preserves the successful create warning for %s results",
  async (kind) => {
    const { request, state, submit } = newJob("retention-warning");
    const job = createCronJob("retention-warning", "Synthetic warning");
    const warning = "Protected actions require a restartable operator grant";
    request.mockResolvedValueOnce(
      kind === "imperative" ? { ...job, warning } : { created: true, job, warning },
    );
    expect((await submit()).result).toEqual({ saved: true, jobId: job.id });
    expect(state.cronNotice).toBe(warning);
    expect(state.cronError).toBeNull();
  },
);

it.each(["imperative", "declarative"] as const)(
  "reports a saved automation's reauthorization requirement with any other %s warning",
  async (kind) => {
    const { request, state, submit } = newJob("creator-scheduled");
    const job = createCronJob("creator-scheduled", "Check the garden", {
      reauthorizationRequired: true,
    });
    const warning = "The delivery target is unavailable.";
    request.mockResolvedValueOnce(
      kind === "imperative" ? { ...job, warning } : { created: true, job, warning },
    );

    expect((await submit()).result).toEqual({ saved: true, jobId: job.id });
    expect(state.cronNotice).toContain("Reauthorization required");
    expect(state.cronNotice).toContain("creator’s authenticated turn in the original conversation");
    expect(state.cronNotice).toContain(warning);
    expect(state.cronError).toBeNull();
  },
);

type Rejection = { form: Partial<CronState["cronForm"]>; field: string; error: string };

function editJob(
  job: CronJob,
  request = requestFor(job.id, { existing: true }),
  overrides: Partial<CronState> = {},
) {
  const state = createState(request, { cronJobs: [job], ...overrides });
  startCronEdit(state, job);
  const submit = async () => {
    expect(await addCronJob(state)).toEqual({ saved: true, jobId: job.id });
    const call = sent(request, "cron.update");
    expect(validateCronUpdateParams(call)).toBe(true);
    return call;
  };
  return { request, state, submit };
}

it("shows a successful edit warning only as feedback for the saved job", async () => {
  const job = makeJob();
  const { request, state, submit } = editJob(job);
  const warning = "Some waiting webhook notices may not be delivered.";
  request.mockResolvedValueOnce({ ...job, warning });
  await submit();
  expect(getCronFeedback(state, "cronNotice")).toBe(warning);
  expect(state.cronEditingJob).not.toHaveProperty("warning");
});

function cloneJob(source: CronJob, overrides: Partial<CronState> = {}) {
  const request = requestFor("clone");
  const state = createState(request, {
    cronJobs: [source],
    cronAgentId: "main",
    ...overrides,
  });
  startCronClone(state, source);
  const submit = async () => {
    expect(await addCronJob(state)).toEqual({ saved: true, jobId: "clone" });
    const call = sent(request);
    expect(validateCronAddParams(call)).toBe(true);
    return call;
  };
  return { request, state, submit };
}

function editFields(stored: Partial<CronJob>, form: Partial<CronState["cronForm"]> = {}) {
  const harness = editJob(makeJob(stored));
  Object.assign(harness.state.cronForm, form);
  return harness;
}

function agentPayload(overrides: Partial<Extract<CronJob["payload"], { kind: "agentTurn" }>> = {}) {
  return { kind: "agentTurn", message: "run", ...overrides } as const;
}

function makeJob(overrides: Partial<CronJob> = {}) {
  return createCronJob("job", "Job", overrides);
}

function revisionConflict() {
  return Object.assign(new Error("cron job definition changed"), {
    details: { code: "CRON_JOB_CHANGED" },
  });
}

const requireRecord = createRequireRecord("record", "expected-label-record");
const hiddenPolicy = {
  toolsAllow: ["read"],
  fallbacks: [],
  allowUnsafeExternalContent: true,
  lightContext: false,
  toolsAllowIsDefault: true,
};

it("preserves an explicit zero timeout in the saved payload", async () => {
  const { call, result } = await newJob("no-timeout", { timeoutSeconds: "0" }).submit();
  expect(result).toEqual({ saved: true, jobId: "no-timeout" });
  expect(call.payload).toMatchObject({ kind: "agentTurn", timeoutSeconds: 0 });
});

function patchOf(call: Record<string, unknown>) {
  return requireRecord(call.patch, "cron.update patch");
}

function sent(request: ReturnType<typeof createMethodRequest>, method = "cron.add") {
  const call = request.mock.calls.find(([name]) => name === method);
  if (!call) {
    throw new Error(`Expected ${method} request call`);
  }
  return requireRecord(call[1], `${method} payload`);
}

it.each([
  [
    { model: "openai/gpt-5.5", thinking: "high", timeoutSeconds: 0, tokenBudget: 50_000 },
    { payloadModel: "", payloadThinking: "", timeoutSeconds: "", tokenBudget: "" },
    { model: null, thinking: null, timeoutSeconds: null, tokenBudget: null },
  ],
  [{ tokenBudget: 50_000 }, { tokenBudget: "20,000" }, { tokenBudget: 20_000 }],
  [{ tokenBudget: 50_000 }, { sessionTarget: "main" }, { tokenBudget: null }],
  [hiddenPolicy, { description: "Metadata changed" }, { lightContext: false }],
] as const)(
  "edits payload overrides without copying authority: %j",
  async (stored, form, expected) => {
    const payload = agentPayload(stored);
    const job = createCronJob("payload", "Payload", { payload });
    const original = structuredClone(job);
    const { state, submit } = editJob(job);
    Object.assign(state.cronForm, form);
    expect(patchOf(await submit()).payload).toEqual({
      kind: "agentTurn",
      message: "run",
      ...expected,
    });
    expect(job).toEqual(original);
  },
);

it("saves exact event timing and clears its owner", async () => {
  const { submit } = editFields(
    {},
    {
      clearAgent: true,
      scheduleExact: true,
      payloadKind: "systemEvent",
      payloadText: "updated",
    },
  );
  const patch = patchOf(await submit());
  expect(patch).toMatchObject({
    agentId: null,
    schedule: { kind: "cron", expr: "0 * * * *", staggerMs: 0 },
    payload: { kind: "systemEvent", text: "updated" },
    delivery: { mode: "none" },
  });
  expect(patch).not.toHaveProperty("deleteAfterRun");
});

it("clears persisted delivery routing", async () => {
  const { submit } = editFields(
    {
      delivery: { mode: "announce", channel: "telegram", to: "123", accountId: "ops" },
    },
    { deliveryChannel: "last", deliveryTo: " ", deliveryAccountId: " " },
  );
  expect(patchOf(await submit()).delivery).toMatchObject({
    mode: "announce",
    channel: "last",
    to: null,
    accountId: null,
  });
});

it.each([
  [0, "0"],
  [Number.MAX_SAFE_INTEGER, "9007199254740.991"],
] as const)("round trips %s ms and clears cloned cooldown", async (cooldownMs, seconds) => {
  const { state, submit } = editFields({ failureAlert: { cooldownMs } });
  expect(state.cronForm.failureAlertCooldownSeconds).toBe(seconds);
  state.cronForm.description = "Metadata changed";
  expect(patchOf(await submit()).failureAlert).toMatchObject({ cooldownMs });
  const clone = cloneJob(makeJob({ failureAlert: { cooldownMs, threadId: 41 } }));
  clone.state.cronForm.failureAlertCooldownSeconds = "";
  const alert = (await clone.submit()).failureAlert;
  expect(alert).toMatchObject({ cooldownMs: undefined, threadId: 41 });
});

it.each([undefined, false, true])(
  "preserves explicit webhook delivery and opt-in on create with standalone=%s",
  async (standalone) => {
    const { state, submit } = newJob("standalone", {
      ...(standalone === undefined ? {} : { standalone }),
      sessionTarget: "isolated",
      sessionKey: " ",
      deliveryMode: "webhook",
      deliveryTo: "https://example.invalid/cron",
    });
    const { call, result } = await submit();
    expect(result).toEqual({ saved: true, jobId: "standalone" });
    const serialized = JSON.stringify(call);
    const wire: unknown = JSON.parse(serialized);
    expect(validateCronAddParams(wire)).toBe(true);
    expect(wire).toMatchObject({
      sessionTarget: "isolated",
      delivery: { mode: "webhook", to: "https://example.invalid/cron" },
    });
    if (standalone) {
      expect(wire).toHaveProperty("standalone", true);
    } else {
      expect(wire).not.toHaveProperty("standalone");
    }
    expect(wire).not.toHaveProperty("sessionKey");
    expect(state.cronForm).toMatchObject({ deliveryMode: "none" });
    expect(state.cronForm).not.toHaveProperty("standalone");
  },
);

it.each([
  [{ sessionTarget: "current" }, "require an isolated session"],
  [{ sessionKey: "agent:main:linked" }, "without a session key"],
  [{ payloadKind: "script", deliveryMode: "announce" }, "Choose a delivery mode"],
] as const)("rejects an incompatible standalone create: %j", async (form, message) => {
  const { request, state } = newJob("standalone", { standalone: true, ...form });
  await expect(addCronJob(state)).resolves.toEqual({ saved: false });
  expect(getCronFeedback(state, "cronError")).toContain(message);
  expect(request).not.toHaveBeenCalled();
  expect(state.cronForm.standalone).toBe(true);
});

it("drops a dormant owner channel when a standalone job will not send results", async () => {
  const { submit } = newJob("standalone", {
    standalone: true,
    deliveryMode: "none",
    deliveryTarget: "owner",
    deliveryChannel: "slack",
    deliveryAccountId: "work",
  });
  const { call } = await submit();
  expect(call.delivery).toEqual({ mode: "none" });
});

it.each(["changed", "failed"])("retires the detach option on a %s job read", async (scenario) => {
  const job = makeJob({ configRevision: "linked", canMakeStandalone: true });
  const request = createMethodRequest(
    { "cron.status": { enabled: true, jobs: 1 } },
    {
      "cron.get": () => {
        if (scenario === "failed") {
          throw new Error("Refresh failed");
        }
        return { ...job, configRevision: "newer" };
      },
    },
  );
  const { state } = editJob(job, request);
  await loadCronStatus(state);
  expect(state.cronEditingJob?.id).toBe(job.id);
  expect(state.cronEditingJob?.canMakeStandalone).toBeUndefined();
});

it("does not turn a normal edit into a detach", async () => {
  const { state, submit } = editJob(makeJob());
  state.cronForm.standalone = true;
  const call = await submit();
  expect(call).not.toHaveProperty("standalone");
  expect(patchOf(call)).not.toHaveProperty("standalone");
});

it("detaches the reviewed revision with no other edits and refreshes the editor and list", async () => {
  const job = makeJob({
    configRevision: "linked-revision",
    sessionTarget: "current",
    sessionKey: "agent:main:linked",
    enabled: false,
    delivery: { mode: "none" },
  });
  const saved: CronJob = {
    ...job,
    configRevision: "detached-revision",
    sessionTarget: "isolated",
    sessionKey: undefined,
  };
  const request = createMethodRequest({
    "cron.update": { ...saved, warning: "Standalone warning" },
    "cron.get": saved,
    "cron.list": jobsPage([saved]),
    "cron.status": { enabled: true, jobs: 1 },
  });
  const { state } = editJob(job, request);
  await expect(makeCronStandalone(state, job)).resolves.toBe(true);
  const call = sent(request, "cron.update");
  expect(validateCronUpdateParams(call)).toBe(true);
  expect(call).toEqual({
    id: job.id,
    expectedConfigRevision: "linked-revision",
    patch: {},
    standalone: true,
  });
  expect(request.mock.calls.map(([method]) => method).toSorted()).toEqual([
    "cron.get",
    "cron.list",
    "cron.status",
    "cron.update",
  ]);
  expect(state.cronEditingJob).toEqual(saved);
  expect(state.cronJobs).toEqual([saved]);
  expect(state.cronForm).toMatchObject({
    sessionTarget: "isolated",
    sessionKey: "",
    enabled: false,
  });
  expect(getCronFeedback(state, "cronNotice")).toBe("Standalone warning");
  expect(state.cronMutations.size).toBe(0);
});

it.each([false, true])(
  "reports stale detach and refreshes without retrying or overwriting a draft (dirty=%s)",
  async (dirty) => {
    const stale = makeJob({ configRevision: "stale" });
    const current = { ...stale, name: "Latest", configRevision: "latest" };
    const request = createMethodRequest(
      {
        "cron.get": current,
        "cron.list": jobsPage([current]),
        "cron.status": { enabled: true, jobs: 1 },
      },
      {
        "cron.update": () => {
          throw revisionConflict();
        },
      },
    );
    const { state } = editJob(stale, request);
    if (dirty) {
      state.cronForm.name = "Draft";
      state.cronFormEdited = true;
    }
    await expect(makeCronStandalone(state, stale)).resolves.toBe(false);
    expect(request.mock.calls.filter(([method]) => method === "cron.update")).toEqual([
      [
        "cron.update",
        { id: stale.id, expectedConfigRevision: "stale", patch: {}, standalone: true },
      ],
    ]);
    expect(state.cronJobs).toEqual([current]);
    expect(state.cronEditingJob?.configRevision).toBe(dirty ? "stale" : "latest");
    expect(state.cronForm.name).toBe(dirty ? "Draft" : "Latest");
    expect(getCronFeedback(state, "cronError")).toContain("cron job definition changed");
    expect(state.cronMutations.size).toBe(0);
  },
);

it("reports a rejected detach without locally changing the job or replaying the write", async () => {
  const job = makeJob();
  const request = createMethodRequest(
    {},
    {
      "cron.update": () => {
        throw new Error("Sign in directly as the automation’s owner to detach it.");
      },
    },
  );
  const { state } = editJob(job, request);
  await expect(makeCronStandalone(state, job)).resolves.toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  expect(state.cronEditingJob).toBe(job);
  expect(state.cronJobs).toEqual([job]);
  expect(getCronFeedback(state, "cronError")).toContain("Sign in directly");
  expect(state.cronMutations.size).toBe(0);
});

it("requires a loaded config revision before form saves, toggles, and detaches", async () => {
  const job = makeJob({ configRevision: undefined });
  const request = vi.fn(async () => {
    throw new Error("unguarded mutation should not be issued");
  });
  const saveState = createState(request, { cronJobs: [job] });
  startCronEdit(saveState, job);
  saveState.cronForm.name = "Unsafe edit";
  await expect(addCronJob(saveState)).resolves.toEqual({ saved: false });
  expect(saveState).toMatchObject({
    cronJobs: [job],
    cronEditingJob: job,
    cronForm: { name: "Unsafe edit" },
  });
  expect(getCronFeedback(saveState, "cronError")).toContain("configuration revision");
  expect(request).not.toHaveBeenCalled();

  const toggleState = createState(request, { cronJobs: [job] });
  await expect(toggleCronJob(toggleState, job, false)).resolves.toBe(false);
  expect(getCronFeedback(toggleState, "cronError")).toContain("configuration revision");
  expect(request).not.toHaveBeenCalled();

  const detachState = createState(request, { cronJobs: [job] });
  await expect(makeCronStandalone(detachState, job)).resolves.toBe(false);
  expect(getCronFeedback(detachState, "cronError")).toContain("configuration revision");
  expect(request).not.toHaveBeenCalled();
});

it("keeps the draft's frozen revision when exact conflict recovery fails", async () => {
  const stale = makeJob({ configRevision: "stale" });
  const current = { ...stale, name: "Current", configRevision: "current" };
  const firstList = createDeferred<CronJobsListResult>();
  const list = vi
    .fn()
    .mockReturnValueOnce(firstList.promise)
    .mockResolvedValue(jobsPage([current]));
  const revisions: unknown[] = [];
  const request = createMethodRequest(
    { "cron.status": { enabled: true, jobs: 1 } },
    {
      "cron.update": (payload) => {
        revisions.push(requireRecord(payload, "update").expectedConfigRevision);
        throw revisionConflict();
      },
      "cron.list": list,
      "cron.get": () => {
        throw new Error("Exact refresh unavailable");
      },
    },
  );
  const { state } = editJob(stale, request);
  state.cronForm.name = "Unsaved";
  const pending = loadCronJobsPage(state, { tableFilters: true });
  expect(await addCronJob(state)).toEqual({ saved: false });
  expect(state).toMatchObject({
    cronForm: { name: "Unsaved" },
    cronEditingJob: { configRevision: "stale" },
  });
  expect(getCronFeedback(state, "cronError")).toContain("Your edits are still here");
  firstList.resolve(jobsPage([current]));
  await pending;
  expect(state).toMatchObject({
    cronJobs: [current],
    cronForm: { name: "Unsaved" },
    cronEditingJob: { configRevision: "stale" },
  });
  expect(await addCronJob(state)).toEqual({ saved: false });
  expect(revisions).toEqual(["stale", "stale"]);
});

it("commits authoritative toggle state and advances an open editor revision", async () => {
  const loadedJob = makeJob({ configRevision: "revision-loaded" });
  const updatedJob = {
    ...loadedJob,
    enabled: false,
    configRevision: "revision-toggled",
  };
  const listResponse = createDeferred<CronJobsListResult>();
  const request = createMethodRequest({
    "cron.update": updatedJob,
    "cron.list": listResponse.promise,
    "cron.status": { enabled: true, jobs: 1 },
  });
  const { state } = editJob(loadedJob, request);
  state.cronForm.name = "Unsaved rename";
  state.cronFormEdited = true;

  const toggle = toggleCronJob(state, loadedJob, false);
  try {
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("cron.list", expect.anything(), {
        signal: expect.any(AbortSignal),
      }),
    );
    expect(request).toHaveBeenCalledWith("cron.status", {});
    expect(sent(request, "cron.update")).toMatchObject({
      id: loadedJob.id,
      expectedConfigRevision: "revision-loaded",
      patch: { enabled: false },
    });
    expect(state).toMatchObject({
      cronJobs: [updatedJob],
      cronEditingJob: updatedJob,
      cronForm: { name: "Unsaved rename" },
    });
  } finally {
    listResponse.resolve(jobsPage([updatedJob]));
    await toggle;
  }
  await expect(toggle).resolves.toBe(true);
  await addCronJob(state);
  const updateCalls = request.mock.calls.filter(([method]) => method === "cron.update");
  expect(updateCalls[1]?.[1]).toMatchObject({
    expectedConfigRevision: "revision-toggled",
    patch: { name: "Unsaved rename" },
  });
});

it("removes confirmed jobs locally before a failed reconciliation", async () => {
  const removedJob = makeJob();
  const remainingJob = createCronJob("job-remaining", "Keep locally");
  const request = createMethodRequest(
    {
      "cron.remove": { ok: true, removed: true },
      "cron.status": { enabled: true, jobs: 1 },
    },
    {
      "cron.list": () => {
        throw new Error("reconciliation unavailable");
      },
    },
  );
  const { state } = editJob(removedJob, request, {
    cronJobs: [removedJob, remainingJob],
    cronJobsTotal: 2,
    cronRunsJobId: removedJob.id,
    cronRuns: [{ ts: 1, jobId: removedJob.id, action: "finished", status: "ok" }],
  });
  await removeCronJob(state, removedJob);
  expect(state).toMatchObject({
    cronJobs: [remainingJob],
    cronJobsTotal: 1,
    cronEditingJob: null,
    cronRunsJobId: null,
    cronRuns: [],
  });
});

it.each<[Partial<CronState["cronForm"]>, string, unknown]>([
  [
    { scheduleKind: "cron", cronExpr: "0 * * * *", staggerAmount: "0x10" },
    "schedule",
    { kind: "cron", expr: "0 * * * *", staggerMs: 16_000 },
  ],
  [
    { failureAlertMode: "custom", failureAlertCooldownSeconds: "1e-3" },
    "failureAlert",
    expect.objectContaining({ cooldownMs: 1 }),
  ],
])("serializes numeric form input %j", async (form, field, expected) => {
  const { call, result } = await newJob("numeric", form).submit();
  expect(result.saved).toBe(true);
  expect(validateCronAddParams(call)).toBe(true);
  expect(call[field]).toEqual(expected);
});

it("requires an explicit clear before saving an existing script payload with a condition trigger", async () => {
  const job = makeJob({
    schedule: { kind: "every", everyMs: 30_000 },
    payload: { kind: "script", script: "json({ state: {} })" },
    trigger: { script: "json({ fire: true })" },
  });
  const { request, state, submit } = editJob(job);
  expect(state.cronForm.triggerEnabled).toBe(true);
  expect(await addCronJob(state)).toEqual({ saved: false });
  expect(state.cronFieldErrors.triggerScript).toBe("cron.errors.triggerScriptPayloadUnsupported");
  expect(request).not.toHaveBeenCalled();

  state.cronForm.triggerEnabled = false;
  const call = await submit();
  expect(patchOf(call).trigger).toBeNull();
  expect(patchOf(call)).not.toHaveProperty("payload");
});

it("clears stored alert routing without losing skipped-run policy", async () => {
  const job = createCronJob("alerts", "Alerts", {
    failureAlert: { channel: "telegram", to: "123", accountId: "bot", includeSkipped: true },
  });
  const { state, submit } = editJob(job);
  Object.assign(state.cronForm, {
    failureAlertChannel: "last",
    failureAlertTo: "",
    failureAlertAccountId: "",
  });
  expect(patchOf(await submit()).failureAlert).toMatchObject({
    channel: "last",
    to: null,
    accountId: null,
    includeSkipped: true,
  });
});

it.each`
  form                                                                                                            | field                            | error
  ${{ scheduleKind: "cron", cronExpr: "bad", cronTz: "" }}                                                        | ${"cronExpr"}                    | ${"cron.errors.cronExprInvalid"}
  ${{ scheduleKind: "cron", cronExpr: "0 7 * * *", cronTz: "Mars/Phobos" }}                                       | ${"cronTz"}                      | ${"cron.errors.cronTzInvalid"}
  ${{ scheduleKind: "cron", staggerAmount: "8640000000000.001", staggerUnit: "seconds" }}                         | ${"staggerAmount"}               | ${"cron.errors.staggerAmountInvalid"}
  ${{ scheduleKind: "cron", staggerAmount: "0.0001" }}                                                            | ${"staggerAmount"}               | ${"cron.errors.staggerAmountInvalid"}
  ${{ timeoutSeconds: "Infinity" }}                                                                               | ${"timeoutSeconds"}              | ${"cron.errors.timeoutInvalid"}
  ${{ everyAmount: "0x10" }}                                                                                      | ${"everyAmount"}                 | ${"cron.errors.everyAmountInvalid"}
  ${{ everyAmount: "29.999", everyUnit: "seconds", triggerEnabled: true, triggerScript: "json({ fire: true })" }} | ${"everyAmount"}                 | ${"cron.errors.triggerIntervalTooShort"}
  ${{ failureAlertMode: "custom", failureAlertAfter: ".5" }}                                                      | ${"failureAlertAfter"}           | ${"Failure alert threshold must be at least 1."}
  ${{ failureAlertMode: "custom", failureAlertCooldownSeconds: "1e308" }}                                         | ${"failureAlertCooldownSeconds"} | ${"Cooldown must be finite and 0 or greater."}
`("rejects invalid $field before RPC", async ({ form, field, error }: Rejection) => {
  const { state, request } = newJob("invalid", form);
  expect(await addCronJob(state)).toEqual({ saved: false });
  expect(state.cronFieldErrors).toHaveProperty(field, error);
  expect(request).not.toHaveBeenCalled();
});

it("copies the saved script and its limits without inheriting its authority", async () => {
  const payload = {
    kind: "script" as const,
    script: 'return { notify: "done" };\n',
    toolsAllow: [],
    timeoutSeconds: 42,
    toolBudget: 3,
  };
  const source = makeJob({
    delivery: { mode: "none" },
    payload: { ...payload, toolsAllowIsDefault: true },
    owner: { agentId: "main", sessionKey: "agent:main:main", accountId: "source" },
  });
  const { state, submit } = cloneJob(source);
  expect(state.cronForm).toMatchObject({ payloadLocked: true, payloadText: payload.script });
  const create = await submit();
  expect(create).toMatchObject({ enabled: false, activationPending: true });
  expect(create.payload).toEqual(payload);
  expect(create).not.toHaveProperty("owner");
});

it.each([
  ["systemEvent", agentPayload(hiddenPolicy), undefined],
  [
    "agentTurn",
    { kind: "command", argv: ["node", "synthetic.mjs"], toolsAllow: [] },
    { script: "return { fire: true }", once: false },
  ],
] satisfies Array<["agentTurn" | "systemEvent", CronJob["payload"], CronJob["trigger"]]>)(
  "clones to %s without inheriting payload authority",
  async (target, payload, trigger) => {
    const source = makeJob({ schedule: { kind: "every", everyMs: 60_000 }, payload, trigger });
    const original = structuredClone(source);
    const { request, state, submit } = cloneJob(source);
    if (payload.kind === "command") {
      expect(state.cronForm.payloadText).toBe("");
      expect(await addCronJob(state)).toEqual({ saved: false });
      expect(state.cronFieldErrors.payloadText).toBe("cron.errors.agentMessageRequired");
      expect(request).not.toHaveBeenCalled();
    }
    Object.assign(state.cronForm, {
      payloadKind: target,
      sessionTarget: target === "systemEvent" ? "main" : "isolated",
      payloadText: "New task",
    });
    const submitted = await submit();
    expect(source).toEqual(original);
    expect(submitted.trigger).toEqual(trigger);
    expect(submitted.payload).toEqual({
      kind: target,
      ...(target === "systemEvent" ? { text: "New task" } : { message: "New task" }),
      toolsAllow: payload.toolsAllow,
    });
  },
);

it.each([
  { schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC", staggerMs: 60_000 } },
  { schedule: { kind: "on-exit", command: "make build", cwd: "/repo" } },
  {
    failureAlert: {
      after: 4,
      cooldownMs: 1_001,
      mode: "webhook",
      to: "https://alerts.example.test/cron",
      accountId: "bot-a",
      includeSkipped: true,
    },
  },
  { failureAlert: { channel: "last", includeSkipped: false, threadId: 41 } },
  { failureAlert: false },
] as const)("clones exact persisted fields: %j", async (fields) => {
  const sourceJob = createCronJob("source", "Source", { ...fields, agentId: "writer" });
  const cronJobs = "schedule" in fields ? [sourceJob] : [];
  const payload = await cloneJob(sourceJob, { cronJobs }).submit();
  expect(payload).toMatchObject({ agentId: "writer", name: "Source copy" });
  for (const [field, expected] of Object.entries(fields)) {
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- verify omitted fields on the wire
    expect(JSON.parse(JSON.stringify(payload[field]))).toEqual(expected);
  }
});

it("clones hidden destinations and leaves failure routing untouched on edit", async () => {
  const sourceJob = createCronJob("job-routing", "Routed job", {
    sessionKey: "agent:ops:main",
    enabled: false,
    deleteAfterRun: false,
    schedule: { kind: "at", at: "2030-01-02T03:04:00.000Z" },
    delivery: {
      mode: "announce",
      accountId: "ops-bot",
      threadId: 42,
      bestEffort: true,
      completionDestination: { mode: "webhook", to: "https://example.test/complete" },
      failureDestination: { mode: "announce", to: "ops" },
    },
  });

  const addPayload = await cloneJob(sourceJob).submit();
  expect(addPayload.delivery).toEqual(sourceJob.delivery);
  expect(addPayload).toMatchObject({
    sessionKey: "agent:ops:main",
    enabled: false,
    deleteAfterRun: false,
  });

  const { state, submit } = editJob(sourceJob);
  state.cronForm.deliveryThreadId = "thread-42";
  const patch = patchOf(await submit());
  expect(patch).not.toHaveProperty("enabled");
  expect(patch.delivery).not.toHaveProperty("failureDestination");
  expect(patch.delivery).toEqual({
    ...sourceJob.delivery,
    failureDestination: undefined,
    threadId: "thread-42",
  });
});

it("reads intervals into the largest exact unit without rounding", () => {
  for (const [everyMs, amount, unit] of [
    [1, "0.001", "seconds"],
    [60_000, "1", "minutes"],
    [7_200_000, "2", "hours"],
    [86_400_000, "1", "days"],
    [8_639_999_999_999_999, "8639999999999.999", "seconds"],
  ] as const) {
    const { state } = editJob(makeJob({ schedule: { kind: "every", everyMs } }));
    expect(state.cronForm.everyUnit).toBe(unit);
    expect(state.cronForm.everyAmount).toBe(amount);
    expect(parseCronDurationMs(state.cronForm.everyAmount, state.cronForm.everyUnit)).toBe(everyMs);
  }
});

it("omits an unchanged minute but sends a genuinely changed minute", async () => {
  const originalAt = new Date(2030, 0, 2, 3, 4, 56, 789).toISOString();
  const original = makeJob({
    schedule: { kind: "at", at: originalAt },
    deleteAfterRun: true,
  });

  const unchanged = editJob(original);
  unchanged.state.cronForm.description = "metadata only";
  expect(patchOf(await unchanged.submit())).not.toHaveProperty("schedule");

  const changed = editJob(original);
  changed.state.cronForm.scheduleAt = "2030-01-02T03:05";
  expect(patchOf(await changed.submit()).schedule).toEqual({
    kind: "at",
    at: new Date(2030, 0, 2, 3, 5).toISOString(),
  });
});

it("preserves inherited alert fields while editing a command with hidden alert controls", async () => {
  const { submit } = editFields(
    {
      payload: { kind: "command", argv: ["node", "report.mjs"] },
      failureAlert: { after: 1, channel: "slack" },
    },
    { description: "Only metadata changed" },
  );
  const patch = patchOf(await submit());
  expect(patch).not.toHaveProperty("payload");
  expect(patch.failureAlert).toEqual({ after: 1, channel: "slack" });
});

it.each([undefined, true, false])(
  "copies the effective cleanup value %s",
  async (deleteAfterRun) => {
    const source = createCronJob("legacy", "Legacy one-shot", {
      schedule: { kind: "at", at: "2030-01-02T03:04:00.000Z" },
      ...(deleteAfterRun === undefined ? {} : { deleteAfterRun }),
    });
    const payload = await cloneJob(source).submit();
    expect(payload.deleteAfterRun).toBe(deleteAfterRun === true);
  },
);

it.each([undefined, true, false])(
  "omits unchanged cleanup %s on an unrelated edit",
  async (deleteAfterRun) => {
    const job = makeJob({
      schedule: { kind: "at", at: "2030-01-02T03:04:00.000Z" },
      ...(deleteAfterRun === undefined ? {} : { deleteAfterRun }),
    });
    const { state, submit } = editJob(job);
    state.cronForm.name = "Only renamed";
    expect(patchOf(await submit())).not.toHaveProperty("deleteAfterRun");
  },
);

it("does not default to deletion when a marked schedule becomes a one-shot", async () => {
  const job = makeJob({ lifetime: "temporary", schedule: { kind: "every", everyMs: 60_000 } });
  const copy = cloneJob(job);
  const edit = editJob(job);
  for (const { state } of [edit, copy]) {
    Object.assign(state.cronForm, scheduleKindPatch(state.cronForm, "at"), {
      scheduleAt: "2030-01-02T03:04",
    });
  }
  expect(patchOf(await edit.submit())).not.toHaveProperty("deleteAfterRun");
  const saved = await copy.submit();
  expect(saved).toMatchObject({ lifetime: "temporary", schedule: { kind: "at" } });
  expect(saved).not.toHaveProperty("deleteAfterRun");
});

it("keeps the new one-shot cleanup default", async () => {
  const { state, submit } = newJob("new-one-shot", {
    scheduleAt: "2030-01-02T03:04",
  });
  Object.assign(state.cronForm, scheduleKindPatch(state.cronForm, "at"));
  expect((await submit()).call.deleteAfterRun).toBe(true);
});
