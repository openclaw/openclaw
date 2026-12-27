import { afterEach, describe, expect, it, vi } from "vitest";
import { listGoogleMeetCalendarEvents } from "./calendar.js";
import { exportGoogleDriveDocumentText } from "./drive.js";
import { fetchGoogleMeetSpace } from "./meet-api.js";
import { resolveGoogleMeetAccessToken } from "./oauth.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const requests = [
  {
    name: "Calendar events.list",
    run: () => listGoogleMeetCalendarEvents({ accessToken: "test-token" }),
  },
  {
    name: "Meet v2",
    run: () => fetchGoogleMeetSpace({ accessToken: "test-token", meeting: "abc-defg-hij" }),
  },
  {
    name: "Drive export",
    run: () =>
      exportGoogleDriveDocumentText({ accessToken: "test-token", documentId: "document-id" }),
  },
  {
    name: "OAuth token",
    run: () =>
      resolveGoogleMeetAccessToken({
        clientId: "client-id",
        refreshToken: "refresh-token",
      }),
  },
] as const;

describe("Google API request timeouts", () => {
  it.each(
    requests.flatMap((request) => [
      { ...request, budget: undefined, expected: 30_000 },
      { ...request, budget: 173, expected: 173 },
      { ...request, budget: 45_000, expected: 45_000 },
    ]),
  )(
    "aborts a stalled $name request after $expected ms",
    async ({ name, run, budget, expected }) => {
      vi.useFakeTimers();
      if (budget !== undefined) {
        const key =
          name === "OAuth token"
            ? "plugin.google-meet.oauth.token-request"
            : "plugin.google-meet.api.request";
        vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ [key]: budget }));
      }
      const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("expected Google API request abort signal"));
            return;
          }
          const rejectAbort = () =>
            reject(signal.reason instanceof Error ? signal.reason : new Error("request aborted"));
          if (signal.aborted) {
            rejectAbort();
            return;
          }
          signal.addEventListener("abort", rejectAbort, { once: true });
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const request = run();
      const timeout = { name: "TimeoutError", message: "request timed out" };
      const rejection = expect(request).rejects.toMatchObject(
        name === "OAuth token"
          ? {
              cause: timeout,
              oauthRefreshOutcome: {
                phase: "token-response",
                outcome: "unchanged",
                recovery: { kind: "later", evidence: "documented-reusable-grant" },
              },
            }
          : timeout,
      );
      await vi.advanceTimersByTimeAsync(0);
      const signal = fetchMock.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await rejection;
    },
  );
});
