import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveCronRateLimitResetAt } from "../../cron/rate-limit-reset.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/runtime-snapshots.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "../auth-profiles/store-runtime.js";
import { isProfileInCooldown } from "../auth-profiles/usage.js";
import { runPreparedCliAgent } from "../cli-runner.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

// mock-isolation: fixture profiles own the store; ambient provider discovery must not add logins.
vi.mock("../../plugins/provider-external-auth-core.js", async () =>
  (await import("../../plugins/provider-external-auth.test-support.js")).createExternalAuthMock(),
);

// The account store reduces failures in a worker, on the real clock.
const RESET_SECONDS = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
const NOTICE = "You've hit your 5-hour limit · resets 4pm (UTC)";
const ACCOUNT_A = "anthropic:a";
const ACCOUNT_B = "anthropic:b";
const config = { auth: { order: { anthropic: [ACCOUNT_A, ACCOUNT_B] } } };

const tempDirs = createTempDirTracker();
afterEach(() => {
  supervisorSpawnMock.mockReset();
  clearRuntimeAuthProfileStoreSnapshots();
});
afterAll(async () => {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  tempDirs.cleanup();
});

// Record shapes captured from Claude Code 2.1.332 refused by a simulated API.
const limitEvent = (info: Record<string, unknown> = {}) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt: RESET_SECONDS,
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    overageDisabledReason: "org_level_disabled",
    isUsingOverage: false,
    ...info,
  },
  session_id: "native-session",
});
const failed = (result = NOTICE) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  result,
  session_id: "native-session",
});
const served = { type: "result", subtype: "success", result: "done", session_id: "native-session" };

function createAccounts() {
  const agentDir = tempDirs.make("openclaw-plan-limit-");
  const token = (value: string) => ({
    type: "token" as const,
    provider: "anthropic",
    token: value,
  });
  saveAuthProfileStore(
    { version: 1, profiles: { [ACCOUNT_A]: token("dummy-a"), [ACCOUNT_B]: token("dummy-b") } },
    agentDir,
    { filterExternalAuthProfiles: false, syncExternalCli: false },
  );
  const readStore = () => {
    clearRuntimeAuthProfileStoreSnapshots();
    return ensureAuthProfileStore(agentDir);
  };
  const runTurn = async (records: unknown[], exitCode = 0, stderr = "") => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        ...createSuccessfulProcessExit(),
        exitCode,
        stderr,
        stdout: records.map((record) => `${JSON.stringify(record)}\n`).join(""),
      }),
    );
    const context = buildPreparedCliRunContext({ config });
    context.backendResolved.bundleMcp = false;
    context.agentDir = agentDir;
    context.authProfileStore = readStore();
    context.effectiveAuthProfileId = ACCOUNT_A;
    return await wrapPreparedCliRunWithTestAdmission(runPreparedCliAgent)(context).catch(
      (error: unknown) => error,
    );
  };
  return { readStore, runTurn };
}

it.each([{ exitCode: 0 }, { exitCode: 1 }])(
  "cools the refused account until the reported plan reset (exit $exitCode)",
  async ({ exitCode }) => {
    const { readStore, runTurn } = createAccounts();

    const startedAt = Date.now();
    const error = await runTurn([limitEvent(), failed()], exitCode);
    const elapsedMs = Date.now() - startedAt;

    expect(error).toMatchObject({ reason: "rate_limit", message: NOTICE });
    const store = readStore();
    const stats = store.usageStats?.[ACCOUNT_A];
    expect(stats).toMatchObject({ cooldownReason: "rate_limit", cooldownModel: "sonnet" });
    const lateMs = (stats?.cooldownUntil ?? 0) - RESET_SECONDS * 1000;
    expect(lateMs).toBeGreaterThanOrEqual(0);
    expect(lateMs).toBeLessThanOrEqual(elapsedMs);
    expect(isProfileInCooldown(store, ACCOUNT_A, undefined, "opus")).toBe(false);
    expect(resolveAuthProfileOrder({ cfg: config, store, provider: "anthropic" })).toEqual([
      ACCOUNT_B,
      ACCOUNT_A,
    ]);
    // Account B can run a scheduled job now, so account A's reset must not delay it.
    expect(resolveCronRateLimitResetAt(error)).toBeUndefined();
  },
);

it.each([
  { name: "no event", records: [failed()] },
  { name: "an allowed status", records: [limitEvent({ status: "allowed" }), failed()] },
  { name: "a warning status", records: [limitEvent({ status: "allowed_warning" }), failed()] },
  { name: "extra usage in use", records: [limitEvent({ isUsingOverage: true }), failed()] },
  { name: "extra usage allowed", records: [limitEvent({ overageStatus: "allowed" }), failed()] },
  { name: "a spend cap", records: [limitEvent({ rateLimitType: "overage" }), failed()] },
  { name: "extra usage reported in use", records: [limitEvent({ overageInUse: true }), failed()] },
  { name: "missing credits", records: [limitEvent({ errorCode: "credits_required" }), failed()] },
  { name: "a pooled spend cap", records: [limitEvent({ limitScope: "group_pool" }), failed()] },
  { name: "an unknown window", records: [limitEvent({ rateLimitType: "five_hour_x" }), failed()] },
  {
    name: "a 5-hour reset days away",
    records: [limitEvent({ resetsAt: RESET_SECONDS + 5 * 24 * 60 * 60 }), failed()],
  },
  {
    name: "a refusal before an interim result",
    records: [
      limitEvent({ rateLimitType: "seven_day_opus" }),
      { ...served, openclaw_interim_result: true },
      failed(),
    ],
  },
  { name: "a missing reset", records: [limitEvent({ resetsAt: undefined }), failed()] },
  { name: "a past reset", records: [limitEvent({ resetsAt: 1_787_034_600 }), failed()] },
  {
    name: "a millisecond reset",
    records: [limitEvent({ resetsAt: RESET_SECONDS * 1000 }), failed()],
  },
  {
    name: "a subagent refusal before a served request",
    records: [
      limitEvent({ rateLimitType: "seven_day_opus" }),
      limitEvent({ status: "allowed" }),
      failed(),
    ],
  },
  {
    name: "a subagent refusal before an unrelated 429",
    records: [
      limitEvent({ rateLimitType: "seven_day_opus" }),
      failed("API Error: 429 Too many requests"),
    ],
  },
])("invents no cooldown from $name", async ({ records }) => {
  const { readStore, runTurn } = createAccounts();

  expect(await runTurn(records)).toMatchObject({ reason: "rate_limit" });

  const stats = readStore().usageStats?.[ACCOUNT_A];
  expect(stats?.lastRateLimitAt).toEqual(expect.any(Number));
  expect(stats?.cooldownUntil).toBeUndefined();
});

it("does not pair a usage-limit notice on stderr with another failure's event", async () => {
  const { readStore, runTurn } = createAccounts();
  const stderr = JSON.stringify(failed());

  const error = await runTurn(
    [limitEvent(), failed("API Error: 429 Too many requests")],
    1,
    stderr,
  );

  expect(error).toMatchObject({ reason: "rate_limit", message: NOTICE });
  expect(readStore().usageStats?.[ACCOUNT_A]?.cooldownUntil).toBeUndefined();
});

it("accepts a weekly reset days away", async () => {
  const { readStore, runTurn } = createAccounts();
  const resetsAt = RESET_SECONDS + 5 * 24 * 60 * 60;

  await runTurn([
    limitEvent({ rateLimitType: "seven_day_opus", resetsAt }),
    failed("You've hit your Opus limit · resets Dec 12, 4pm (UTC)"),
  ]);

  expect(readStore().usageStats?.[ACCOUNT_A]?.cooldownUntil).toBeGreaterThanOrEqual(
    resetsAt * 1000,
  );
});

it("does not carry a served turn's event into the next turn", async () => {
  const { readStore, runTurn } = createAccounts();

  expect(await runTurn([limitEvent(), served])).toMatchObject({ payloads: [{ text: "done" }] });
  expect(readStore().usageStats?.[ACCOUNT_A]?.cooldownUntil).toBeUndefined();
  expect(await runTurn([failed()])).toMatchObject({ reason: "rate_limit" });
  expect(readStore().usageStats?.[ACCOUNT_A]?.cooldownUntil).toBeUndefined();
});
