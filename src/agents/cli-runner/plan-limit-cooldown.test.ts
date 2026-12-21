import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveCronRateLimitResetAt } from "../../cron/rate-limit-reset.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/runtime-snapshots.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "../auth-profiles/store-runtime.js";
import { isProfileInCooldown } from "../auth-profiles/usage.js";
import { resolveCliCooldownModelId, selectCliExecutionAuthProfile } from "../cli-execution-auth.js";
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

const RESET_SECONDS = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
const NOTICE = "You've hit your 5-hour limit · resets 4pm (UTC)";
const OPUS_NOTICE = "You've hit your Opus limit · resets 4pm (UTC)";
const ACCOUNT_A = "anthropic:a";
const ACCOUNT_B = "anthropic:b";
const config = { auth: { order: { anthropic: [ACCOUNT_A, ACCOUNT_B] } } };

const tempDirs = createTempDirTracker();
afterEach(() => {
  vi.restoreAllMocks();
  supervisorSpawnMock.mockReset();
  clearRuntimeAuthProfileStoreSnapshots();
});
afterAll(async () => {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  tempDirs.cleanup();
});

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

const toJsonl = (records: unknown[]) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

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
  const runContext = async (context: ReturnType<typeof buildPreparedCliRunContext>) => {
    context.backendResolved.bundleMcp = false;
    context.agentDir = agentDir;
    context.authProfileStore = readStore();
    context.effectiveAuthProfileId = ACCOUNT_A;
    return await wrapPreparedCliRunWithTestAdmission(runPreparedCliAgent)(context).catch(
      (error: unknown) => error,
    );
  };
  const runTurn = async (records: unknown[], exitCode = 0, stderr = "", model = "sonnet") => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        ...createSuccessfulProcessExit(),
        exitCode,
        stderr,
        stdout: toJsonl(records),
      }),
    );
    return await runContext(buildPreparedCliRunContext({ config, model }));
  };
  const runNodeTurn = async (records: unknown[], exitCode: number, truncated: boolean) => {
    vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementationOnce(async (params) => {
      params.onProgress(toJsonl(records));
      return { ok: true, payloadJSON: JSON.stringify({ exitCode, stderrTail: "", truncated }) };
    });
    const sessionEntry = { sessionId: "s1", updatedAt: 1, execHost: "node", execNode: "node-a" };
    return await runContext(buildPreparedCliRunContext({ config, sessionEntry }));
  };
  return { readStore, runTurn, runNodeTurn };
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
    expect(stats).toMatchObject({ cooldownReason: "rate_limit" });
    expect(stats?.cooldownModel).toBeUndefined();
    const lateMs = (stats?.cooldownUntil ?? 0) - RESET_SECONDS * 1000;
    expect(lateMs).toBeGreaterThanOrEqual(0);
    expect(lateMs).toBeLessThanOrEqual(elapsedMs);
    expect(resolveCronRateLimitResetAt(error)).toBeUndefined();
  },
);

const freshOrder = (store: ReturnType<typeof ensureAuthProfileStore>, model: string) =>
  resolveAuthProfileOrder({
    cfg: config,
    store,
    provider: "anthropic",
    forModel: resolveCliCooldownModelId("claude-cli", model, config),
  });

it.each([
  { rateLimitType: "five_hour", notice: NOTICE },
  { rateLimitType: "seven_day", notice: "You've hit your weekly limit · resets 4pm (UTC)" },
])("steers every model off the account after a shared $rateLimitType refusal", async (limit) => {
  const { readStore, runTurn } = createAccounts();

  await runTurn([limitEvent({ rateLimitType: limit.rateLimitType }), failed(limit.notice)]);

  const store = readStore();
  for (const model of ["sonnet", "opus"]) {
    expect(isProfileInCooldown(store, ACCOUNT_A, undefined, model)).toBe(true);
    expect(freshOrder(store, model)).toEqual([ACCOUNT_B, ACCOUNT_A]);
  }
});

it.each([
  {
    rateLimitType: "seven_day_opus",
    notice: OPUS_NOTICE,
    limited: "opus",
    stored: "claude-opus-5-5",
    other: "sonnet",
  },
  {
    rateLimitType: "seven_day_sonnet",
    notice: "You've hit your Sonnet limit · resets 4pm (UTC)",
    limited: "sonnet",
    stored: "claude-sonnet-5-5",
    other: "opus",
  },
])(
  "keeps a $rateLimitType refusal on its own model",
  async ({ rateLimitType, notice, limited, stored, other }) => {
    const { readStore, runTurn } = createAccounts();

    await runTurn([limitEvent({ rateLimitType }), failed(notice)], 0, "", limited);

    const store = readStore();
    expect(store.usageStats?.[ACCOUNT_A]).toMatchObject({
      cooldownReason: "rate_limit",
      cooldownModel: stored,
    });
    expect(freshOrder(store, limited)).toEqual([ACCOUNT_B, ACCOUNT_A]);
    expect(freshOrder(store, other)).toEqual([ACCOUNT_A, ACCOUNT_B]);
  },
);

it.each([
  { refused: "opus", fresh: "claude-opus-5-5" },
  { refused: "claude-opus-5-5", fresh: "opus" },
  { refused: "claude-opus-5-5[1m]", fresh: "opus" },
  { refused: "opus", fresh: "claude-opus-5-5[1m]" },
])("holds Opus refused as $refused when a fresh chat names $fresh", async ({ refused, fresh }) => {
  const { readStore, runTurn } = createAccounts();

  await runTurn(
    [limitEvent({ rateLimitType: "seven_day_opus" }), failed(OPUS_NOTICE)],
    0,
    "",
    refused,
  );

  const store = readStore();
  expect(freshOrder(store, fresh)).toEqual([ACCOUNT_B, ACCOUNT_A]);
  expect(freshOrder(store, "claude-sonnet-5-5")).toEqual([ACCOUNT_A, ACCOUNT_B]);
});

it.each([
  { model: "opus", expected: ACCOUNT_B },
  { model: "sonnet", expected: ACCOUNT_A },
])("does not promote an automatic pick cooling for a fresh $model chat", async (pick) => {
  const { readStore, runTurn } = createAccounts();

  await runTurn(
    [limitEvent({ rateLimitType: "seven_day_opus" }), failed(OPUS_NOTICE)],
    0,
    "",
    "opus",
  );

  const selection = selectCliExecutionAuthProfile({
    cliExecutionProvider: "claude-cli",
    authProfileProvider: "anthropic",
    config,
    store: readStore(),
    selected: { authProfileId: ACCOUNT_A, authProfileIdSource: "auto" },
    forModel: pick.model,
  });
  expect(selection).toMatchObject({ kind: "stored", profileId: pick.expected });
});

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
      failed(OPUS_NOTICE),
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
      failed(OPUS_NOTICE),
    ],
  },
  {
    name: "a subagent's weekly refusal before a 5-hour notice",
    records: [limitEvent({ rateLimitType: "seven_day_opus" }), failed()],
  },
  {
    name: "a subagent's weekly refusal before a session notice",
    records: [
      limitEvent({ rateLimitType: "seven_day" }),
      failed("You've hit your session limit · resets 4pm (UTC)"),
    ],
  },
  {
    name: "a subagent's Opus refusal before a Sonnet notice",
    records: [
      limitEvent({ rateLimitType: "seven_day_opus" }),
      failed("You've hit your Sonnet limit · resets 4pm (UTC)"),
    ],
  },
  ...["weekly", "Opus", "Fable"].map((label) => ({
    name: `a subagent's 5-hour refusal before a ${label} notice`,
    records: [limitEvent(), failed(`You've hit your ${label} limit · resets 4pm (UTC)`)],
  })),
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

it.each([
  { truncated: false, exitCode: 0 },
  { truncated: false, exitCode: 1 },
  { truncated: true, exitCode: 0 },
  { truncated: true, exitCode: 1 },
])(
  "trusts a paired node's event only from a complete stream (truncated $truncated, exit $exitCode)",
  async ({ truncated, exitCode }) => {
    const { readStore, runNodeTurn } = createAccounts();

    const error = await runNodeTurn(
      [limitEvent({ rateLimitType: "seven_day_opus" }), failed(OPUS_NOTICE)],
      exitCode,
      truncated,
    );

    expect(error).toMatchObject({ reason: "rate_limit", message: OPUS_NOTICE });
    const stats = readStore().usageStats?.[ACCOUNT_A];
    expect(stats?.lastRateLimitAt).toEqual(expect.any(Number));
    expect(stats?.cooldownUntil).toEqual(truncated ? undefined : expect.any(Number));
  },
);

it("prefers an explicit retry instruction over the plan reset", async () => {
  const { readStore, runTurn } = createAccounts();

  const startedAt = Date.now();
  await runTurn([limitEvent(), failed(`${NOTICE}. Please retry in 30 minutes`)]);

  const cooldownUntil = readStore().usageStats?.[ACCOUNT_A]?.cooldownUntil;
  expect(cooldownUntil).toBeGreaterThanOrEqual(startedAt + 30 * 60 * 1000);
  expect(cooldownUntil).toBeLessThan(RESET_SECONDS * 1000);
});

it.each([
  { rateLimitType: "five_hour", label: "session" },
  { rateLimitType: "seven_day", label: "weekly" },
  { rateLimitType: "seven_day_sonnet", label: "Sonnet" },
  { rateLimitType: "seven_day_sonnet", label: "weekly" },
  { rateLimitType: "seven_day_overage_included", label: "Fable" },
  { rateLimitType: "seven_day_opus", label: "usage" },
])("pairs a $rateLimitType event with a $label limit notice", async ({ rateLimitType, label }) => {
  const { readStore, runTurn } = createAccounts();

  await runTurn([
    limitEvent({ rateLimitType }),
    failed(`You've hit your ${label} limit · resets 4pm (UTC)`),
  ]);

  expect(readStore().usageStats?.[ACCOUNT_A]?.cooldownUntil).toBeGreaterThanOrEqual(
    RESET_SECONDS * 1000,
  );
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
