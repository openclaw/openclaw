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
type PrepareParams = { profileId?: string; onAuthStore?: (value: typeof store) => void };

beforeEach(() => {
  resetIsolatedCompletionTestState();
  store = prepareQuotaProfiles();
  store.profiles[third] = { type: "token", provider: "openai", token: third };
  prepareAttempts([first, backup, third]);
  mocks.prepareSimpleCompletionModel.mockImplementation(
    async ({ profileId = first, onAuthStore }: PrepareParams) => {
      onAuthStore?.(store);
      const profile = store.profiles[profileId];
      return profile
        ? {
            model: { provider: "openai", id: "gpt-test", api: "openai-responses" },
            auth: {
              apiKey: profile.token,
              source: `profile:${profileId}`,
              mode: "token",
              profileId,
            },
          }
        : { error: `No credentials found for profile "${profileId}".` };
    },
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

it.each([
  ["rate_limit", rateLimit],
  ["billing", billing],
])("answers from the next account after a %s failure", async (_reason, message) => {
  await expect(complete({ [first]: message })).resolves.toMatchObject({ text: backup });
  expect(usedProfiles()).toEqual([first, backup]);
});

it("reports the first limit after every account was tried once", async () => {
  prepareAttempts([first, backup]);
  await expect(
    complete({ [first]: rateLimit, [backup]: "429 Too many requests. Retry after 120 seconds." }),
  ).rejects.toMatchObject({ code: "output-rejected", cause: { retryAfterMs: 90_000 } });
  expect(usedProfiles()).toEqual([first, backup]);
});

it("skips an account that is cooling down for the same model", async () => {
  prepareAttempts([first, backup]);
  Object.assign(store, {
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
  ["sign-in refusal", "401 Invalid API key", [first, backup, third]],
  ["request error", "400 Invalid request", [first, backup]],
])("keeps the first limit after a second account's %s", async (_name, message, used) => {
  await expect(
    complete({ [first]: rateLimit, [backup]: message, [third]: rateLimit }),
  ).rejects.toMatchObject({ retryableRateLimit: true, cause: { retryAfterMs: 90_000 } });
  expect(usedProfiles()).toEqual(used);
});

it("stops when a second account's error carries a tool call", async () => {
  const toolCall = { type: "toolCall" as const, id: "call-1", name: "update_plan", arguments: {} };
  hoisted.dispatch.mockResolvedValueOnce(isolatedErrorReply(rateLimit)).mockResolvedValueOnce({
    assistant: { ...isolatedAssistant([toolCall], "error"), errorMessage: "429 from backup" },
  });
  const request = isolatedRequest({ agentHarnessRuntimeOverride: undefined });
  await expect(runIsolatedCompletion(request)).rejects.toMatchObject({
    message: "429 from backup",
    cause: { status: 429 },
  });
  expect(usedProfiles()).toEqual([first, backup]);
});

it("skips an account that was disconnected while the first request ran", async () => {
  const pending = complete({ [first]: rateLimit });
  hoisted.dispatch.mockImplementationOnce(async () => {
    delete store.profiles[backup];
    return isolatedErrorReply(rateLimit);
  });
  await expect(pending).resolves.toMatchObject({ text: third });
  expect(usedProfiles()).toEqual([first, third]);
});

it("tries the next account when the first is held back before sending", async () => {
  hoisted.dispatch.mockRejectedValueOnce(
    new FailoverError("429 Shared model rate limit.", { reason: "rate_limit", status: 429 }),
  );
  hoisted.dispatch.mockResolvedValueOnce(isolatedReply("done"));
  const request = isolatedRequest({ agentHarnessRuntimeOverride: undefined });
  await expect(runIsolatedCompletion(request)).resolves.toMatchObject({ text: "done" });
  expect(usedProfiles()).toEqual([first, backup]);
});

it.each([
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
