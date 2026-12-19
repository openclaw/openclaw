import * as providerAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveGoogleMeetAccessToken, waitForGoogleMeetAuthCode } from "./oauth.js";

function mockTokenResponse(response: Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response),
  );
}

const resolveToken = (overrides: Parameters<typeof resolveGoogleMeetAccessToken>[0] = {}) =>
  resolveGoogleMeetAccessToken({
    clientId: "client-id",
    refreshToken: "refresh-token",
    ...overrides,
  });
const waitForCode = (overrides: Partial<Parameters<typeof waitForGoogleMeetAuthCode>[0]>) =>
  waitForGoogleMeetAuthCode({
    state: "state-token",
    manual: false,
    interactive: true,
    timeoutMs: 60_000,
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
    promptInput: async () => "unused",
    writeLine: () => {},
    ...overrides,
  });

describe("Google Meet OAuth", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects oversized OAuth token responses", async () => {
    mockTokenResponse(
      new Response(new Uint8Array(300 * 1024), {
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(resolveToken()).rejects.toThrow(
      "Google OAuth token: JSON response exceeds 262144 bytes",
    );
  });

  it.each([
    ["invalid clock", 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER, 3_600_000],
    ["zero lifetime", 1_780_056_000_000, 0, 1_780_056_000_000],
  ] as const)("bounds token expiry: %s", async (_name, now, expiresIn, expected) => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    mockTokenResponse(Response.json({ access_token: "new-access-token", expires_in: expiresIn }));
    expect((await resolveToken()).expiresAt).toBe(expected);
  });

  it.each(["paste", "listener"] as const)(
    "finishes interactive local sign-in via %s while both answers are available",
    async (winner) => {
      const callback = Promise.withResolvers<{
        type: "authorization_code";
        code: string;
        state: string;
        parameters: URLSearchParams;
      }>();
      const waitForCallback = vi.fn(() => callback.promise);
      vi.spyOn(providerAuthRuntime, "waitForLocalOAuthCallback").mockImplementation(
        async (params) => {
          const result = await providerAuthRuntime.waitForOAuthRedirect({
            server: { waitForCallback },
            paste: params.paste,
            expectedState: params.expectedState,
          });
          if (result.type !== "authorization_code") {
            throw new Error("Unexpected OAuth error");
          }
          return result;
        },
      );
      let pasteSignal: AbortSignal | undefined;
      const promptInput = vi.fn(async (_message: string, signal?: AbortSignal) => {
        pasteSignal = signal;
        if (winner === "listener") {
          callback.resolve({
            type: "authorization_code",
            code: "auth-code-123",
            state: "state-token",
            parameters: new URLSearchParams({ code: "auth-code-123", state: "state-token" }),
          });
          return await new Promise<string>(() => {});
        }
        return "http://localhost:8085/oauth2callback?code=auth-code-123&state=state-token";
      });

      await expect(waitForCode({ promptInput })).resolves.toBe("auth-code-123");
      expect(promptInput).toHaveBeenCalledOnce();
      expect(waitForCallback).toHaveBeenCalledOnce();
      expect(pasteSignal?.aborted).toBe(true);
    },
  );

  it("asks again when a pasted redirect belongs to another sign-in", async () => {
    const promptInput = vi
      .fn<(message: string) => Promise<string>>()
      .mockResolvedValueOnce("http://localhost:8085/oauth2callback?code=stale&state=other")
      .mockResolvedValueOnce(
        "http://localhost:8085/oauth2callback?code=auth-code-123&state=state-token",
      );
    const lines: string[] = [];
    await expect(
      waitForCode({ manual: true, promptInput, writeLine: (message) => lines.push(message) }),
    ).resolves.toBe("auth-code-123");
    expect(promptInput).toHaveBeenCalledTimes(2);
    expect(lines).toContain(
      "This address belongs to a different sign-in attempt. Use the link from this sign-in.",
    );
  });

  it("does not offer paste to a non-interactive caller", async () => {
    const timeoutError = new Error("OAuth callback timeout");
    const callback = vi
      .spyOn(providerAuthRuntime, "waitForLocalOAuthCallback")
      .mockRejectedValueOnce(timeoutError);
    const promptInput = vi.fn(async () => "unused");
    await expect(waitForCode({ interactive: false, promptInput })).rejects.toBe(timeoutError);
    expect(callback).toHaveBeenCalledWith(
      expect.not.objectContaining({ paste: expect.anything() }),
    );
    expect(promptInput).not.toHaveBeenCalled();
  });
});
