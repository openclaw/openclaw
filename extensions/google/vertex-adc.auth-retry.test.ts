import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGoogleVertexAdcState } from "./google-oauth.test-support.js";

const { getAccessTokenMock, googleAuthMock, resetIsAvailableCacheMock } = vi.hoisted(() => {
  const getAccessTokenMockLocal = vi.fn();
  return {
    getAccessTokenMock: getAccessTokenMockLocal,
    googleAuthMock: vi.fn(function GoogleAuthMock() {
      return {
        getAccessToken: getAccessTokenMockLocal,
      };
    }),
    resetIsAvailableCacheMock: vi.fn(),
  };
});

vi.mock("google-auth-library", () => ({
  GoogleAuth: googleAuthMock,
  gcpMetadata: { resetIsAvailableCache: resetIsAvailableCacheMock },
}));

let resolveGoogleVertexAuthorizedUserHeaders: typeof import("./vertex-adc.js").resolveGoogleVertexAuthorizedUserHeaders;

describe("google vertex ADC google-auth-library failure recovery", () => {
  const tempDirs: string[] = [];

  beforeAll(async () => {
    ({ resolveGoogleVertexAuthorizedUserHeaders } = await import("./vertex-adc.js"));
  });

  beforeEach(async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-google-vertex-auth-retry-"));
    tempDirs.push(tempDir);
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
    vi.stubEnv("CLOUDSDK_CONFIG", "");
    vi.stubEnv("HOME", path.join(tempDir, "home"));
    vi.stubEnv("APPDATA", "");
    vi.stubEnv("GOOGLE_CLOUD_QUOTA_PROJECT", "");
    getAccessTokenMock.mockReset();
    googleAuthMock.mockClear();
    resetIsAvailableCacheMock.mockReset();
    resetGoogleVertexAdcState();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetGoogleVertexAdcState();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    vi.doUnmock("google-auth-library");
    vi.resetModules();
  });

  it("retries once with a fresh GoogleAuth after a non-timeout failure", async () => {
    getAccessTokenMock
      .mockRejectedValueOnce(new Error("Could not load the default credentials"))
      .mockResolvedValueOnce("ya29.recovered-token");

    const headers = resolveGoogleVertexAuthorizedUserHeaders();
    await vi.advanceTimersByTimeAsync(250);

    await expect(headers).resolves.toEqual({ Authorization: "Bearer ya29.recovered-token" });
    expect(googleAuthMock).toHaveBeenCalledTimes(2);
    expect(getAccessTokenMock).toHaveBeenCalledTimes(2);
  });

  it("recovers after an outage even though the library remembers the missed lookup", async () => {
    let metadataUp = false;
    let remembered: boolean | undefined;
    resetIsAvailableCacheMock.mockImplementation(() => {
      remembered = undefined;
    });
    getAccessTokenMock.mockImplementation(async () => {
      remembered ??= metadataUp;
      if (!remembered) {
        throw new Error("Could not load the default credentials");
      }
      return "ya29.after-outage";
    });

    const failed = expect(resolveGoogleVertexAuthorizedUserHeaders()).rejects.toThrow(
      "Could not load the default credentials",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;

    metadataUp = true;
    expect(resetIsAvailableCacheMock).toHaveBeenCalledTimes(1);
    await expect(resolveGoogleVertexAuthorizedUserHeaders()).resolves.toEqual({
      Authorization: "Bearer ya29.after-outage",
    });
  });

  it("does not keep a failed GoogleAuth cached for later calls", async () => {
    getAccessTokenMock
      .mockRejectedValueOnce(new Error("Could not load the default credentials"))
      .mockRejectedValueOnce(new Error("Could not load the default credentials"))
      .mockResolvedValueOnce("ya29.later-token");

    const failed = resolveGoogleVertexAuthorizedUserHeaders();
    const failedExpectation = expect(failed).rejects.toThrow(
      "Could not load the default credentials",
    );
    await vi.advanceTimersByTimeAsync(250);
    await failedExpectation;
    expect(googleAuthMock).toHaveBeenCalledTimes(2);

    await expect(resolveGoogleVertexAuthorizedUserHeaders()).resolves.toEqual({
      Authorization: "Bearer ya29.later-token",
    });
    expect(googleAuthMock).toHaveBeenCalledTimes(3);
    expect(getAccessTokenMock).toHaveBeenCalledTimes(3);
  });

  it("evicts on TimeoutError without performing an extra retry", async () => {
    getAccessTokenMock
      .mockRejectedValueOnce(new DOMException("request timed out", "TimeoutError"))
      .mockResolvedValueOnce("ya29.after-timeout");

    await expect(resolveGoogleVertexAuthorizedUserHeaders()).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(googleAuthMock).toHaveBeenCalledTimes(1);

    await expect(resolveGoogleVertexAuthorizedUserHeaders()).resolves.toEqual({
      Authorization: "Bearer ya29.after-timeout",
    });
    expect(googleAuthMock).toHaveBeenCalledTimes(2);
  });

  it("keeps retry attempts inside a single 30-second owner deadline after a slow failure", async () => {
    getAccessTokenMock
      .mockImplementationOnce(
        () =>
          new Promise<string>((_, reject) => {
            setTimeout(() => reject(new Error("late metadata failure")), 29_000);
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>(() => {
            // Intentionally never resolves to assert the shared 30s owner deadline.
          }),
      );

    const pending = resolveGoogleVertexAuthorizedUserHeaders();
    const expectation = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });

    await vi.advanceTimersByTimeAsync(29_250);
    expect(googleAuthMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(750);
    await expectation;
  });

  it("skips retrying when remaining deadline cannot cover backoff while still evicting the client", async () => {
    getAccessTokenMock
      .mockImplementationOnce(
        () =>
          new Promise<string>((_, reject) => {
            setTimeout(() => reject(new Error("near-deadline failure")), 29_800);
          }),
      )
      .mockResolvedValueOnce("ya29.next-call-token");

    const failed = resolveGoogleVertexAuthorizedUserHeaders();
    const failedExpectation = expect(failed).rejects.toThrow("near-deadline failure");
    await vi.advanceTimersByTimeAsync(29_800);
    await failedExpectation;
    expect(googleAuthMock).toHaveBeenCalledTimes(1);

    await expect(resolveGoogleVertexAuthorizedUserHeaders()).resolves.toEqual({
      Authorization: "Bearer ya29.next-call-token",
    });
    expect(googleAuthMock).toHaveBeenCalledTimes(2);
  });

  it("does not replace a newer identity when an old client fails late", async () => {
    const [tempDir] = tempDirs;
    if (tempDir === undefined) {
      throw new Error("Missing Vertex ADC test directory");
    }
    const old = Promise.withResolvers<string>();
    getAccessTokenMock.mockReturnValueOnce(old.promise).mockResolvedValue("new-token");
    const stale = expect(resolveGoogleVertexAuthorizedUserHeaders()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    vi.stubEnv("HOME", path.join(tempDir, "other"));
    await resolveGoogleVertexAuthorizedUserHeaders();
    old.reject(new Error("stale client"));
    await vi.advanceTimersByTimeAsync(250);
    await stale;
    await resolveGoogleVertexAuthorizedUserHeaders();
    expect(googleAuthMock).toHaveBeenCalledTimes(2);
    expect(getAccessTokenMock).toHaveBeenCalledTimes(3);
  });

  it("still caches a successful GoogleAuth client", async () => {
    getAccessTokenMock
      .mockResolvedValueOnce("ya29.cached-token")
      .mockResolvedValueOnce("ya29.cached-token");

    await expect(resolveGoogleVertexAuthorizedUserHeaders()).resolves.toEqual({
      Authorization: "Bearer ya29.cached-token",
    });
    await expect(resolveGoogleVertexAuthorizedUserHeaders()).resolves.toEqual({
      Authorization: "Bearer ya29.cached-token",
    });

    expect(resetIsAvailableCacheMock).not.toHaveBeenCalled();
    expect(googleAuthMock).toHaveBeenCalledTimes(1);
    expect(getAccessTokenMock).toHaveBeenCalledTimes(2);
  });
});
