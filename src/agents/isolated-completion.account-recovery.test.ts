import { beforeEach, expect, it, vi } from "vitest";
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
let store: AuthProfileStore;

function saveAccounts(...types: string[]) {
  const ids = [first, backup, third].slice(0, types.length);
  store = { version: 1, profiles: {}, order: { test: ids } };
  ids.forEach((id, i) => {
    const type = types[i];
    const authFlow = type === "shared-oauth" ? "chatgpt-token-sharing" : undefined;
    store.profiles[id] =
      type === "token"
        ? { type, provider, token: id }
        : type === "api_key" || type === "setup"
          ? { type: "api_key", provider, key: type === "setup" ? "sk-ant-oat01-example" : id }
          : createOAuthRefreshCredential({ provider, access: id, authFlow });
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
      const mode = profile.type === "api_key" ? "api-key" : profile.type;
      return {
        model: { provider, id: "haiku", api: "anthropic-messages" },
        auth: { apiKey: profile.key ?? profileId, mode, profileId, source: `profile:${profileId}` },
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

const signIns = ["oauth", "shared-oauth", "token"];
it.each([
  ...[...signIns, "api_key"].flatMap((from) => signIns.map((to) => [from, to])),
  ["api_key", "api_key"],
])("allows %s to %s", async (from, to) => {
  saveAccounts(from, to);
  dispatch.mockResolvedValueOnce(limited);
  await expect(run()).resolves.toMatchObject({ text: backup });
  expect(used()).toEqual([first, backup]);
});

it.each([...signIns, "setup", "stale order", "replacement"])(
  "blocks payment after %s",
  async (from) => {
    saveAccounts(from === "stale order" || from === "replacement" ? "token" : from, "api_key");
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
  },
);

it("skips a paid key but tries the next sign-in after a billing limit", async () => {
  saveAccounts("token", "api_key", "token");
  dispatch.mockResolvedValueOnce(
    isolatedErrorReply("Your credit balance is too low to access the API."),
  );
  await expect(run()).resolves.toMatchObject({ text: third });
  expect(used()).toEqual([first, third]);
});

it.each(["token", "setup"])("never returns to a key after %s", async (middle) => {
  saveAccounts("api_key", middle, "api_key");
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
