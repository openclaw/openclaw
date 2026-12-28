import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGoogleUltraOAuthProbe } from "../../scripts/qa/google-ultra-oauth-probe.js";

const deps = vi.hoisted(() => ({
  readStore: vi.fn(),
  refresh: vi.fn(),
  turn: vi.fn(),
  prepare: vi.fn(),
  own: vi.fn(),
}));
vi.mock("../../src/agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/agents/auth-profiles.js")>()),
  loadAuthProfileStoreWithoutExternalProfilesAsync: deps.readStore,
  resolveApiKeyForProfile: deps.refresh,
}));
vi.mock("../../src/agents/auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/agents/auth-profiles/usage.js")>()),
  prepareAuthProfileModelProbe: deps.prepare,
}));
vi.mock("../../src/agents/isolated-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/agents/isolated-completion.js")>()),
  runIsolatedCompletion: deps.turn,
}));
vi.mock("../../src/cli/local-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/local-state-owner.js")>()),
  runWithLocalStateOwner: deps.own,
}));

const profile = {
  type: "oauth",
  provider: "google",
  subscriptionType: "google-ai-ultra",
  refresh: "mock-refresh",
  access: "mock-old",
  dpop: { jwk: { d: "mock-bound-key" } },
};
const refreshed = { ...profile, access: "mock-new", refresh: "mock-rotated-refresh" };
const store = (credential: unknown = profile) => ({ profiles: { selected: credential } });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("OPENCLAW_STATE_DIR", "/fixture/approved-state");
  vi.stubEnv("GEMINI_API_KEY", undefined);
  vi.stubEnv("GOOGLE_API_KEY", undefined);
  vi.stubEnv("OPENCLAW_LIVE_GEMINI_KEY", undefined);
  deps.own.mockImplementation(({ runLocal }) =>
    runLocal({ signal: new AbortController().signal, assertCurrent: () => {} }),
  );
  deps.readStore.mockResolvedValueOnce(store()).mockResolvedValueOnce(store(refreshed));
  deps.refresh.mockResolvedValue({ profileId: "selected", credential: refreshed });
  deps.prepare.mockReturnValue({ matchesBearer: () => true });
  deps.turn.mockResolvedValue({ text: "pong" });
});
afterEach(() => vi.unstubAllEnvs());

describe("QA live Ultra OAuth subprocess proof", () => {
  it("refreshes the single profile, checks the saved binding, and pins the turn", async () => {
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(0);
    expect(deps.own).toHaveBeenCalledWith(expect.objectContaining({ onForeignOwner: "refuse" }));
    expect(deps.refresh).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "selected",
        forceRefresh: true,
        allowProfileFallback: false,
      }),
    );
    const validate = deps.refresh.mock.calls[0]?.[0].validateOAuthCredential;
    expect(() => validate({ ...refreshed, dpop: { jwk: { d: "wrong-binding" } } })).toThrow();
    expect(deps.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ store: store(refreshed), profileId: "selected" }),
    );
    expect(deps.turn).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "google",
        model: "gemini-3.5-flash-lite",
        authProfileId: "selected",
        agentHarnessRuntimeOverride: "openclaw",
        accountProbe: expect.objectContaining({ api: "google-interactions" }),
      }),
    );
  });

  it.each([
    { ...profile, provider: "google-gemini-cli" },
    { ...profile, type: "api_key" },
    { ...profile, subscriptionType: undefined },
    { ...profile, dpop: undefined },
  ])("rejects non-Ultra or unbound auth without refreshing", async (credential) => {
    deps.readStore.mockReset().mockResolvedValue(store(credential));
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(20);
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(deps.turn).not.toHaveBeenCalled();
  });

  it("rejects ambient keys and refuses to make a turn on a different or unsaved profile", async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic-key");
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(20);
    expect(deps.own).not.toHaveBeenCalled();
    vi.stubEnv("GEMINI_API_KEY", undefined);
    deps.refresh.mockResolvedValue({ profileId: "wrong", credential: refreshed });
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(21);
    expect(deps.turn).not.toHaveBeenCalled();
  });

  it("never refreshes without local ownership", async () => {
    deps.own.mockRejectedValueOnce(new Error("foreign owner"));
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(20);
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(deps.turn).not.toHaveBeenCalled();
  });

  it("rejects a refresh result that is not present in the persisted profile", async () => {
    deps.readStore.mockReset().mockResolvedValue(store());
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(21);
    expect(deps.turn).not.toHaveBeenCalled();
  });

  it("does not start a turn when the rotated refresh token was not persisted", async () => {
    deps.readStore
      .mockReset()
      .mockResolvedValueOnce(store())
      .mockResolvedValueOnce(store({ ...refreshed, refresh: profile.refresh }));
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(21);
    expect(deps.turn).not.toHaveBeenCalled();
  });

  it("does not pass a failed or unverified text turn", async () => {
    deps.turn.mockResolvedValue({ text: "not the marker" });
    await expect(runGoogleUltraOAuthProbe("/fixture/scratch")).resolves.toBe(22);
  });
});
