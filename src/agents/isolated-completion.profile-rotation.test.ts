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

const hoisted = vi.hoisted(() => ({ dispatch: vi.fn(), markAuthProfileFailure: vi.fn() }));

vi.mock("./harness/builtin-openclaw.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/builtin-openclaw.js")>()),
  createOpenClawAgentHarness: () => ({
    id: "openclaw",
    label: "OpenClaw",
    runIsolatedCompletionV2: hoisted.dispatch,
  }),
}));
vi.mock("./auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/usage.js")>()),
  markAuthProfileFailure: hoisted.markAuthProfileFailure,
}));

const first = "openai:first";
const backup = "openai:backup";
const third = "openai:third";
const rateLimit = "429 Too many requests. Retry after 90 seconds.";
const billing = "Your credit balance is too low to access the API.";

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

beforeEach(() => {
  resetIsolatedCompletionTestState();
  hoisted.markAuthProfileFailure.mockResolvedValue(undefined);
  store = prepareQuotaProfiles();
  store.profiles[third] = { type: "token", provider: "openai", token: third };
  prepareAttempts([first, backup, third]);
  mocks.prepareSimpleCompletionModel.mockImplementation(
    async ({ profileId = first }: { profileId?: string }) => ({
      model: { provider: "openai", id: "gpt-test", api: "openai-responses" },
      auth: {
        apiKey: store.profiles[profileId]!.token,
        source: `profile:${profileId}`,
        mode: "token",
        profileId,
      },
    }),
  );
});

function complete(replies: Record<string, string>, overrides: { authProfileId?: string } = {}) {
  hoisted.dispatch.mockImplementation(async ({ authorization }) => {
    const failure = replies[authorization.auth.profileId];
    return failure ? isolatedErrorReply(failure) : isolatedReply(authorization.auth.profileId);
  });
  return runIsolatedCompletion(
    isolatedRequest({ agentHarnessRuntimeOverride: undefined, ...overrides }),
  );
}

const usedProfiles = () =>
  hoisted.dispatch.mock.calls.map(([params]) => params.authorization.auth.profileId);
const expectSaved = (saved: string[][]) =>
  vi.waitFor(() =>
    expect(
      hoisted.markAuthProfileFailure.mock.calls.map(([params]) => [
        params.profileId,
        params.reason,
      ]),
    ).toEqual(saved),
  );

it.each([
  ["rate_limit", rateLimit],
  ["billing", billing],
])("answers from the next account after a %s failure", async (reason, message) => {
  await expect(complete({ [first]: message })).resolves.toMatchObject({ text: backup });
  expect(usedProfiles()).toEqual([first, backup]);
  await expectSaved([[first, reason]]);
});

it("reports the first limit after every account was tried once", async () => {
  prepareAttempts([first, backup]);
  await expect(
    complete({ [first]: rateLimit, [backup]: "429 Too many requests. Retry after 120 seconds." }),
  ).rejects.toMatchObject({ code: "output-rejected", cause: { retryAfterMs: 90_000 } });
  expect(usedProfiles()).toEqual([first, backup]);
  await expectSaved([
    [first, "rate_limit"],
    [backup, "rate_limit"],
  ]);
});

it("skips an account that is cooling down for the same model", async () => {
  prepareAttempts([first, backup]);
  mocks.ensureAuthProfileStore.mockReturnValue({
    ...store,
    usageStats: {
      [backup]: {
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "rate_limit",
        cooldownModel: "gpt-test",
      },
    },
  });
  await expect(complete({ [first]: rateLimit })).rejects.toThrow("429");
  expect(usedProfiles()).toEqual([first]);
});

it.each([
  ["sign-in refusal", "401 Invalid API key", "auth", [first, backup, third]],
  ["request error", "400 Invalid request", undefined, [first, backup]],
])("keeps the first limit after a second account's %s", async (_name, message, reason, used) => {
  await expect(
    complete({ [first]: rateLimit, [backup]: message, [third]: rateLimit }),
  ).rejects.toMatchObject({ retryableRateLimit: true, cause: { retryAfterMs: 90_000 } });
  expect(usedProfiles()).toEqual(used);
  await expectSaved([
    [first, "rate_limit"],
    ...(reason
      ? [
          [backup, reason],
          [third, "rate_limit"],
        ]
      : []),
  ]);
});

it("stops when a second account's error carries a tool call", async () => {
  const toolCall = { type: "toolCall" as const, id: "call-1", name: "update_plan", arguments: {} };
  hoisted.dispatch.mockResolvedValueOnce(isolatedErrorReply(rateLimit)).mockResolvedValueOnce({
    assistant: { ...isolatedAssistant([toolCall], "error"), errorMessage: "429 from backup" },
  });
  const request = isolatedRequest({ agentHarnessRuntimeOverride: undefined });
  await expect(runIsolatedCompletion(request)).rejects.toThrow("429 from backup");
  expect(usedProfiles()).toEqual([first, backup]);
});

it("records the limit when no other account can be tried", async () => {
  prepareAttempts([first]);
  await expect(complete({ [first]: rateLimit })).rejects.toThrow(rateLimit);
  expect(usedProfiles()).toEqual([first]);
  await expectSaved([[first, "rate_limit"]]);
});

it("tries the next account when the limit cannot be saved", async () => {
  hoisted.markAuthProfileFailure.mockRejectedValueOnce(new Error("store is read-only"));
  await expect(complete({ [first]: rateLimit })).resolves.toMatchObject({ text: backup });
});

it("returns the limit without waiting for account storage", async () => {
  prepareAttempts([first]);
  mocks.ensureAuthProfileStore
    .mockReturnValueOnce(store)
    .mockReturnValueOnce(new Promise(() => {}));
  await expect(complete({ [first]: rateLimit })).rejects.toThrow(rateLimit);
  expect(mocks.ensureAuthProfileStore).toHaveBeenCalledTimes(2);
});

it("does not save a limit against a key that was replaced meanwhile", async () => {
  const replaced = { ...store.profiles, [first]: { ...store.profiles[first]!, token: "new" } };
  mocks.ensureAuthProfileStore
    .mockReturnValueOnce(store)
    .mockReturnValueOnce({ ...store, profiles: replaced });
  await expect(complete({ [first]: rateLimit, [backup]: billing })).resolves.toMatchObject({
    text: third,
  });
  await expectSaved([[backup, "billing"]]);
});

it("tries the next account when the first is held back before sending", async () => {
  hoisted.dispatch.mockRejectedValueOnce(
    new FailoverError("429 Shared model rate limit.", { reason: "rate_limit", status: 429 }),
  );
  hoisted.dispatch.mockResolvedValueOnce(isolatedReply("done"));
  const request = isolatedRequest({ agentHarnessRuntimeOverride: undefined });
  await expect(runIsolatedCompletion(request)).resolves.toMatchObject({ text: "done" });
  expect(usedProfiles()).toEqual([first, backup]);
  await expectSaved([]);
});

it.each([
  ["a chosen account", rateLimit, { authProfileId: first }, () => {}],
  ["a refused sign-in", "403 Permission denied", {}, () => {}],
  [
    "a failed account lookup",
    rateLimit,
    {},
    () => mocks.ensureAuthProfileStore.mockRejectedValueOnce(new Error("store unavailable")),
  ],
])("keeps one attempt and the original error for %s", async (_name, message, overrides, setup) => {
  setup();
  await expect(complete({ [first]: message }, overrides)).rejects.toThrow(message);
  expect(usedProfiles()).toEqual([first]);
  await expectSaved([]);
});
