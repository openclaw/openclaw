import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { resolveNextcloudTalkRoomKind } from "./room-info.js";

const REQUEST_TIMEOUT_MS = 500;

describe("nextcloud talk room info fetch timeout", () => {
  it("bounds hanging room info GET requests", async () => {
    const received = createDeferred<void>();
    const runtime = createRuntimeSpies();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await withServer(
        (request) => {
          expect(request.method).toBe("GET");
          expect(request.url).toBe("/ocs/v2.php/apps/spreed/api/v4/room/abc123");
          request.resume();
          received.resolve();
        },
        async (baseUrl) => {
          const lookup = resolveNextcloudTalkRoomKind({
            account: {
              accountId: "acct-hanging-room-info",
              baseUrl,
              config: {
                apiUser: "bot",
                apiPassword: "secret",
                network: { dangerouslyAllowPrivateNetwork: true },
              },
            } as never,
            roomToken: "abc123",
            runtime,
            timeoutMs: REQUEST_TIMEOUT_MS,
          });

          const outcome = lookup.catch((error: unknown) => error);
          await Promise.race([
            received.promise,
            outcome.then(() => {
              throw new Error("Room lookup settled before the server received it");
            }),
          ]);
          await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
          const failure = await outcome;
          expect(failure).toBeInstanceOf(Error);
          expect(failure).toMatchObject({
            name: expect.stringMatching(/^(AbortError|TimeoutError)$/),
          });
        },
      );
    } finally {
      vi.useRealTimers();
    }
    expect(runtime.error).not.toHaveBeenCalled();
  });
});
