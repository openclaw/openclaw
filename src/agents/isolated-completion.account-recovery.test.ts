import { beforeEach, expect, it, vi } from "vitest";
import { FailoverError } from "./failover/error.js";
import {
  isolatedAssistant,
  isolatedErrorReply,
  isolatedReply,
  isolatedRequest,
  prepareQuotaProfiles,
  isolatedCompletionMocks as mocks,
  nativeAuthPlan,
  resetIsolatedCompletionTestState,
  runIsolatedCompletion,
} from "./isolated-completion.test-support.js";

const hoisted = vi.hoisted(() => ({ dispatch: vi.fn() }));

vi.mock("./harness/builtin-openclaw.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/builtin-openclaw.js")>()),
  createOpenClawAgentHarness: () => ({
    id: "openclaw",
    label: "OpenClaw",
    runIsolatedCompletionV2: hoisted.dispatch,
  }),
}));

const first = "openai:first";
const backup = "openai:backup";
const third = "openai:third";
const rateLimit = "429 Too many requests. Retry after 90 seconds.";

const { harnessAuthProvider: _harnessOwner, ...hostPlan } = nativeAuthPlan;
const prepareAttempts = (profileIds: string[]) =>
  mocks.prepareAgentRuntimeAuth.mockReturnValue({
    plan: hostPlan,
    attempts: profileIds.map((profileId) => ({
      kind: "profile",
      profileId,
      plan: { ...hostPlan, forwardedAuthProfileId: profileId },
    })),
  });

let store: ReturnType<typeof prepareQuotaProfiles>;

async function prepareAccount({ profileId = first }: { profileId?: string }) {
  const profile = store.profiles[profileId];
  return profile
    ? {
        model: { provider: "openai", id: "gpt-test", api: "openai-responses" },
        auth: {
          apiKey: profile.token,
          source: `profile:${profileId}`,
          mode: profile.type === "api_key" ? "api-key" : profile.type,
          profileId,
        },
      }
    : { error: `No credentials found for profile "${profileId}".` };
}

beforeEach(() => {
  resetIsolatedCompletionTestState();
  hoisted.dispatch.mockReset();
  store = prepareQuotaProfiles();
  store.profiles[third] = { type: "token", provider: "openai", token: third };
  prepareAttempts([first, backup, third]);
  mocks.prepareSimpleCompletionModel.mockImplementation(prepareAccount);
});

const request = (overrides: Parameters<typeof isolatedRequest>[0] = {}) =>
  isolatedRequest({
    agentHarnessRuntimeOverride: undefined,
    tryOtherAccounts: true,
    ...overrides,
  });

function complete(
  replies: Record<string, string>,
  overrides?: Parameters<typeof isolatedRequest>[0],
) {
  hoisted.dispatch.mockImplementation(async ({ authorization }) => {
    const failure = replies[authorization.auth.profileId];
    return failure ? isolatedErrorReply(failure) : isolatedReply(authorization.auth.profileId);
  });
  return runIsolatedCompletion(request(overrides));
}

const usedProfiles = () =>
  hoisted.dispatch.mock.calls.map(([params]) => params.authorization.auth.profileId);

it.each([
  ["rate limit", rateLimit],
  ["billing", "Your credit balance is too low to access the API."],
])("answers from the next account after a %s failure", async (_reason, message) => {
  await expect(complete({ [first]: message })).resolves.toMatchObject({ text: backup });
  expect(usedProfiles()).toEqual([first, backup]);
});

it("tries the next account when the first is held back before sending", async () => {
  hoisted.dispatch
    .mockRejectedValueOnce(
      new FailoverError("429 Shared model rate limit.", { reason: "rate_limit", status: 429 }),
    )
    .mockResolvedValueOnce(isolatedReply("done"));
  await expect(runIsolatedCompletion(request())).resolves.toMatchObject({ text: "done" });
  expect(usedProfiles()).toEqual([first, backup]);
});

it.each([
  ["limit", "429 Too many requests. Retry after 120 seconds.", [first, backup, third]],
  ["sign-in refusal", "401 Invalid API key", [first, backup, third]],
  ["request error", "400 Invalid request", [first, backup]],
])("keeps the first limit after a second account's %s", async (_name, message, used) => {
  await expect(
    complete({ [first]: rateLimit, [backup]: message, [third]: message }),
  ).rejects.toMatchObject({ retryableRateLimit: true, cause: { retryAfterMs: 90_000 } });
  expect(usedProfiles()).toEqual(used);
});

it("stops when a second account's error carries a tool call", async () => {
  const toolCall = { type: "toolCall" as const, id: "call-1", name: "update_plan", arguments: {} };
  hoisted.dispatch.mockResolvedValueOnce(isolatedErrorReply(rateLimit)).mockResolvedValueOnce({
    assistant: { ...isolatedAssistant([toolCall], "error"), errorMessage: "429 from backup" },
  });
  await expect(runIsolatedCompletion(request())).rejects.toThrow("429 from backup");
  expect(usedProfiles()).toEqual([first, backup]);
});

it.each([
  ["disconnected", () => delete store.profiles[backup]],
  [
    "put on hold",
    () =>
      Object.assign(store, {
        usageStats: {
          [backup]: { cooldownUntil: Date.now() + 60_000, cooldownReason: "rate_limit" },
        },
      }),
  ],
])("skips an account %s while the first request runs", async (_name, change) => {
  const pending = complete({ [first]: rateLimit });
  hoisted.dispatch.mockImplementationOnce(async () => {
    change();
    return isolatedErrorReply(rateLimit);
  });
  await expect(pending).resolves.toMatchObject({ text: third });
  expect(usedProfiles()).toEqual([first, third]);
});

it.each([
  ["skips an unlisted API key", undefined, [first]],
  ["uses an API key the user listed", { openai: [first, backup] }, [first, backup]],
])("%s after a subscription limit", async (_name, order, used) => {
  Object.assign(store, { order });
  store.profiles[backup] = { type: "api_key", provider: "openai", token: backup };
  prepareAttempts([first, backup]);
  await complete({ [first]: rateLimit }).catch(() => undefined);
  expect(usedProfiles()).toEqual(used);
});

it.each(["sign-in", "reply"])("leaves time for the fallback after a stalled %s", async (stage) => {
  if (stage === "sign-in") {
    mocks.prepareSimpleCompletionModel.mockImplementation((params: { profileId?: string }) =>
      params.profileId === backup ? new Promise(() => {}) : prepareAccount(params),
    );
  }
  const startedAt = performance.now();
  hoisted.dispatch.mockResolvedValueOnce(isolatedErrorReply(rateLimit)).mockImplementation(
    ({ abortSignal }: { abortSignal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  await expect(runIsolatedCompletion(request({ timeoutMs: 1_000 }))).rejects.toMatchObject({
    retryableRateLimit: true,
  });
  expect(performance.now() - startedAt).toBeLessThan(900);
  expect(usedProfiles()).toEqual(stage === "sign-in" ? [first] : [first, backup]);
});

it.each([
  ["another caller", rateLimit, { tryOtherAccounts: undefined }, () => {}],
  ["a chosen account", rateLimit, { authProfileId: first }, () => {}],
  ["a refused sign-in", "403 Permission denied", {}, () => {}],
  ["the only account", rateLimit, {}, () => prepareAttempts([first])],
  [
    "a failed account lookup",
    rateLimit,
    {},
    () =>
      mocks.prepareAgentRuntimeAuth.mockImplementation(() => {
        throw new Error("lookup failed");
      }),
  ],
])("keeps one attempt and the original error for %s", async (_name, message, overrides, setup) => {
  setup();
  await expect(complete({ [first]: message }, overrides)).rejects.toThrow(message);
  expect(usedProfiles()).toEqual([first]);
});
