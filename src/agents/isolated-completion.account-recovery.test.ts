import { beforeEach, expect, it, vi } from "vitest";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { createOAuthRefreshCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover/error.js";
import {
  isolatedErrorReply,
  isolatedReply,
  isolatedRequest,
  isolatedCompletionMocks as mocks,
  preparedModelRuntime,
  resetIsolatedCompletionTestState,
  runIsolatedCompletion,
} from "./isolated-completion.test-support.js";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("./harness/builtin-openclaw.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/builtin-openclaw.js")>()),
  createOpenClawAgentHarness: () => ({ id: "openclaw", runIsolatedCompletionV2: dispatch }),
}));

const { prepareAgentRuntimeAuth } = await vi.importActual<
  typeof import("./runtime-plan/prepare-auth.js")
>("./runtime-plan/prepare-auth.js");
const provider = "test";
const [first, backup, third] = ["test:a", "test:b", "test:c"] as const;
const rateLimit = "429 Too many requests. Retry after 90 seconds.";
const limited = isolatedErrorReply(rateLimit);
const setupToken = (id: string) => `sk-ant-oat01-example-${id}`;
const signIns = ["oauth", "shared-oauth", "token", "setup", "setup-ref"];
const paidKeys = ["api_key", "paid-ref"];
let store: AuthProfileStore;

function saveAccounts(...types: string[]) {
  const ids = [first, backup, third].slice(0, types.length);
  store = { version: 1, profiles: {}, order: { test: ids } };
  ids.forEach((id, i) => {
    const type = types[i];
    const authFlow = type === "shared-oauth" ? "chatgpt-token-sharing" : undefined;
    if (type === "setup-ref" || type === "paid-ref") {
      const ref = type === "setup-ref" ? "TEST_SETUP" : "TEST_PAID";
      store.profiles[id] = {
        type: "api_key",
        provider,
        keyRef: { source: "env", provider: "default", id: ref },
      };
    } else if (type === "setup" || type === "api_key") {
      store.profiles[id] = {
        type: "api_key",
        provider,
        key: type === "setup" ? setupToken(id) : id,
      };
    } else {
      store.profiles[id] =
        type === "token"
          ? { type, provider, token: id }
          : createOAuthRefreshCredential({ provider, access: id, authFlow });
    }
  });
}

beforeEach(() => {
  resetIsolatedCompletionTestState();
  saveAccounts("token", "token", "token");
  mocks.ensureAuthProfileStore.mockImplementation(() => structuredClone(store));
  mocks.prepareAgentRuntimeAuth.mockImplementation(prepareAgentRuntimeAuth);
  mocks.prepareSimpleCompletionModel.mockImplementation(
    async ({ profileId = first, authStore = store }) => {
      const profile = authStore.profiles[profileId];
      const apiKey = profile.keyRef
        ? mintSecretSentinel(
            profile.keyRef.id === "TEST_SETUP" ? setupToken(profileId) : profileId,
            {
              label: "isolated-auth",
            },
          )
        : (profile.key ?? profileId);
      const mode = profile.type === "api_key" ? "api-key" : profile.type;
      return {
        model: { provider, id: "haiku", api: "anthropic-messages" },
        auth: { apiKey, mode, profileId, source: `profile:${profileId}` },
      };
    },
  );
  dispatch
    .mockReset()
    .mockImplementation(async ({ authorization }) => isolatedReply(authorization.auth.profileId));
});

const request = { provider, model: "haiku", agentHarnessRuntimeOverride: undefined };
const run = (overrides: Parameters<typeof isolatedRequest>[0] = {}) =>
  runIsolatedCompletion(isolatedRequest({ ...request, tryOtherAccounts: true, ...overrides }));
const used = () => dispatch.mock.calls.map(([params]) => params.authorization.auth.profileId);

it("tries another account after a preflight limit", async () => {
  dispatch.mockRejectedValueOnce(new FailoverError("429", { reason: "rate_limit" }));
  await expect(run()).resolves.toMatchObject({ text: backup });
  expect(used()).toEqual([first, backup]);
});

it.each([
  ["429 Retry after 120 seconds.", [first, backup, third]],
  ["401 Invalid API key", [first, backup, third]],
  ["400 Invalid request", [first, backup]],
])("preserves the original retry time after %s", async (message, ids) => {
  dispatch.mockResolvedValueOnce(limited).mockResolvedValue(isolatedErrorReply(message));
  await expect(run()).rejects.toMatchObject({
    retryableRateLimit: true,
    cause: { retryAfterMs: 90000 },
  });
  expect(used()).toEqual(ids);
});

it("rejects tool calls even in a backup quota error", async () => {
  const error = isolatedErrorReply("429 from backup");
  error.assistant.content.push({ type: "toolCall", id: "1", name: "update_plan", arguments: {} });
  dispatch.mockResolvedValueOnce(limited).mockResolvedValueOnce(error);
  await expect(run()).rejects.toThrow("429 from backup");
  expect(used()).toEqual([first, backup]);
});

it.each(["disconnected", "on hold"])("skips an account %s after dispatch", async (state) => {
  dispatch.mockImplementationOnce(async () => {
    if (state === "disconnected") {
      delete store.profiles[backup];
    } else {
      store.usageStats = {
        [backup]: { cooldownUntil: Date.now() + 60000, cooldownReason: "rate_limit" },
      };
    }
    return limited;
  });
  await expect(run()).resolves.toMatchObject({ text: third });
  expect(used()).toEqual([first, third]);
});

const credentials = [...signIns, ...paidKeys];
const pairs = credentials.flatMap((from) => credentials.map((to) => [from, to]));
for (const prefix of [[], ["api_key"]]) {
  const limitedIds = prefix.length ? [first, backup] : [first];
  const answer = prefix.length ? third : backup;
  it.each(pairs)(`after ${limitedIds.length} limits: %s → %s`, async (from, to) => {
    saveAccounts(...prefix, from, to);
    limitedIds.forEach(() => dispatch.mockResolvedValueOnce(limited));
    if (signIns.includes(from) && paidKeys.includes(to)) {
      await expect(run()).rejects.toThrow(rateLimit);
      expect(used()).toEqual(limitedIds);
    } else {
      await expect(run()).resolves.toMatchObject({ text: answer });
      expect(used()).toEqual([...limitedIds, answer]);
    }
  });
}

it.each(["stale order", "replacement"])("blocks payment after %s", async (from) => {
  saveAccounts("token", "api_key");
  if (from === "stale order") {
    store.order = { test: ["test:gone"] };
  }
  dispatch.mockImplementationOnce(async () => {
    if (from === "replacement") {
      saveAccounts("api_key", "api_key");
    }
    return limited;
  });
  await expect(run()).rejects.toThrow(rateLimit);
  expect(used()).toEqual([first]);
});

it.each(paidKeys.flatMap((paid) => signIns.map((last) => [paid, last])))(
  "skips %s but tries %s after a billing limit",
  async (paid, last) => {
    saveAccounts("token", paid, last);
    dispatch.mockResolvedValueOnce(
      isolatedErrorReply("Your credit balance is too low to access the API."),
    );
    await expect(run()).resolves.toMatchObject({ text: third });
    expect(used()).toEqual([first, third]);
  },
);

it.each(signIns)("stays off paid keys when a second sign-in (%s) fails", async (middle) => {
  saveAccounts("token", middle, "api_key");
  dispatch.mockResolvedValueOnce(limited).mockResolvedValueOnce(limited);
  await expect(run()).rejects.toThrow(rateLimit);
  expect(used()).toEqual([first, backup]);
});

it.each(["sign-in", "reply"])("bounds backup %s and keeps the quota error", async (stage) => {
  const budget = new AbortController();
  using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(budget.signal);
  const stall = (signal: AbortSignal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      budget.abort();
    });
  dispatch.mockResolvedValueOnce(limited);
  if (stage === "sign-in") {
    const prepare = mocks.prepareSimpleCompletionModel.getMockImplementation()!;
    mocks.prepareSimpleCompletionModel.mockImplementation((params) =>
      params.profileId ? stall(params.signal) : prepare(params),
    );
  } else {
    dispatch.mockImplementationOnce(({ abortSignal }) => stall(abortSignal));
  }
  await expect(run()).rejects.toMatchObject({ retryableRateLimit: true });
  expect(timeout.mock.calls.at(-1)?.[0]).toBeLessThanOrEqual(500);
  expect(used()).toEqual(stage === "reply" ? [first, backup] : [first]);
});

it.each([
  ["another caller", rateLimit, { tryOtherAccounts: undefined }, () => {}],
  ["a chosen account", rateLimit, { authProfileId: first }, () => {}],
  ["a refused sign-in", "403 Permission denied", {}, () => {}],
  ["the only account", rateLimit, {}, () => saveAccounts("token")],
  [
    "a provider binding",
    rateLimit,
    {},
    () =>
      Object.assign(preparedModelRuntime, {
        config: { models: { providers: { test: { apiKey: first } } } },
      }),
  ],
  [
    "a failed lookup",
    rateLimit,
    {},
    () => mocks.ensureAuthProfileStore.mockRejectedValue(new Error("lookup failed")),
  ],
])("keeps one attempt and the original error for %s", async (_name, message, overrides, setup) => {
  setup();
  dispatch.mockResolvedValueOnce(isolatedErrorReply(message));
  await expect(run(overrides)).rejects.toThrow(message);
  expect(used()).toEqual([first]);
});
