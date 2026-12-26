import type { LookupAddress } from "node:dns";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, expect, it, vi } from "vitest";
import { MatrixClient } from "../extensions/matrix/test-api.js";
import { withChannelReadAuthority } from "../src/shared/channel-read-authority.js";

const { lookup } = vi.hoisted(() => ({
  lookup: vi.fn<(hostname: string, options: { all: true }) => Promise<LookupAddress[]>>(),
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const overrides = {
    lookup,
  };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

const DNS_ANSWER: LookupAddress[] = [{ address: "127.0.0.1", family: 4 }];
const PROFILE = { displayname: "Nested Matrix reader" };
const withAuthority = <T>(run: () => Promise<T>) => withChannelReadAuthority(() => undefined, run);

class SdkCallbackMatrixClient extends MatrixClient {
  async runSdkDecryptionCallback(callback: () => Promise<void>): Promise<void> {
    const event = this.client.getEventMapper({ decrypt: false })({ type: "m.room.encrypted" });
    vi.spyOn(event, "isBeingDecrypted").mockReturnValue(true);
    vi.spyOn(event, "getDecryptionPromise").mockImplementation(callback);
    await this.client.decryptEventIfNeeded(event);
  }

  async readKeyBackupVersion() {
    return await this.client.http.fetch(
      "http://127.0.0.1:8008/_matrix/client/v3/room_keys/version",
    );
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { closeB: true, request: "profile" },
  { closeB: false, request: "profile" },
  { closeB: true, request: "backup version" },
] as const)("guards SDK callback scope: closed=$closeB, $request", async ({ closeB, request }) => {
  lookup.mockReset().mockResolvedValue(DNS_ANSWER);
  const dnsStarted = createDeferred<void>();
  const dnsResult = createDeferred<LookupAddress[]>();
  const finishB = createDeferred<void>();
  lookup.mockImplementationOnce(() => {
    dnsStarted.resolve();
    return dnsResult.promise;
  });
  const runtimeFetch = vi.fn<typeof fetch>(async () => Response.json(PROFILE));
  vi.stubGlobal("__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__", {
    Agent: function MockAgent() {},
    EnvHttpProxyAgent: function MockEnvHttpProxyAgent() {},
    ProxyAgent: function MockProxyAgent() {},
    fetch: runtimeFetch,
  });
  const client = new SdkCallbackMatrixClient("http://127.0.0.1:8008", "fixture-token", {
    ssrfPolicy: { allowPrivateNetwork: true },
  });
  let decryption: Promise<void> | undefined;
  let nestedRequest: Promise<unknown> | undefined;

  try {
    await withAuthority(async () => {
      decryption = client.runSdkDecryptionCallback(() =>
        withAuthority(async () => {
          nestedRequest =
            request === "profile"
              ? client.getUserProfile("@nested:example.org")
              : client.readKeyBackupVersion();
          await finishB.promise;
        }),
      );
      await dnsStarted.promise;
      if (closeB) {
        finishB.resolve();
        await decryption;
      }

      const result = closeB
        ? expect(nestedRequest).rejects.toThrow("Channel read ended. Retry the action.")
        : expect(nestedRequest).resolves.toEqual(PROFILE);
      dnsResult.resolve(DNS_ANSWER);
      await result;
      expect(runtimeFetch).toHaveBeenCalledTimes(closeB ? 0 : 1);

      finishB.resolve();
      await decryption;
    });
  } finally {
    finishB.resolve();
    dnsResult.resolve(DNS_ANSWER);
    await Promise.allSettled([decryption, nestedRequest]);
    await client.stopWithoutPersist();
  }
});
