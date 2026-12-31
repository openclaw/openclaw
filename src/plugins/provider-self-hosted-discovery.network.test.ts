import type { LookupAddress } from "node:dns";
import { Agent, EnvHttpProxyAgent, ProxyAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachModelProviderRequestTransport } from "../agents/provider-request-config.js";
import { closeProviderTransportDispatcherPool } from "../agents/provider-transport-dispatcher-pool.js";
import { buildGuardedModelFetch } from "../agents/provider-transport-fetch.js";
import { PROVIDER_RUNTIME_TEST_MODEL } from "./provider-runtime.test-support.js";
import { discoverOpenAICompatibleLocalModels } from "./provider-self-hosted-discovery.js";

const lookupMock = vi.hoisted(() => vi.fn<() => Promise<LookupAddress[]>>());
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const overrides = {
    lookup: lookupMock,
  };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

const baseUrl = "http://local-provider.example:8081/v1";
const model = {
  ...PROVIDER_RUNTIME_TEST_MODEL,
  id: "local-model",
  provider: "llama-cpp",
  api: "openai-completions" as const,
  baseUrl,
};

function stubFetch(
  run = async () => Response.json({ data: [{ id: "local-model" }] }),
  address?: string,
) {
  if (address) {
    lookupMock.mockResolvedValue([{ address, family: address.includes(":") ? 6 : 4 }]);
  }
  const fetch = vi.fn(run);
  vi.stubGlobal("__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__", {
    Agent,
    EnvHttpProxyAgent,
    ProxyAgent,
    fetch,
  });
  return fetch;
}

afterEach(async () => {
  await closeProviderTransportDispatcherPool();
  lookupMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("discovery request authority and proxy routing", () => {
  it("rechecks authority after DNS before sending credentials", async () => {
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
      vi.stubEnv(name, undefined);
    }
    let authorized = true;
    const revoked = new Error("Synthetic setup authority revoked");
    lookupMock.mockImplementation(async () => {
      authorized = false;
      return [{ address: "93.184.216.34", family: 4 }];
    });
    const fetch = stubFetch();

    const result = await discover({
      apiKey: "synthetic-setup-key",
      discoverRuntimeContext: false,
      beforeRequest: () => {
        if (!authorized) {
          throw revoked;
        }
      },
    });

    expect(lookupMock).toHaveBeenCalledOnce();
    expect(result).toEqual({ kind: "unreachable", error: revoked });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes a public model-list request through the ambient HTTP proxy", async () => {
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("http_proxy", undefined);
    vi.stubEnv("HTTPS_PROXY", undefined);
    vi.stubEnv("https_proxy", undefined);
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    const fetch = stubFetch(undefined, "93.184.216.34");

    const result = await discover({
      baseUrl: "http://public-provider.example/v1",
      discoverRuntimeContext: false,
    });

    expect(result).toMatchObject({
      kind: "success",
      rows: [{ model: { id: "local-model" } }],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "http://public-provider.example/v1/models",
      expect.objectContaining({ dispatcher: expect.any(EnvHttpProxyAgent) }),
    );
  });

  it.each([
    { name: "the server", location: undefined, sent: { credentialSent: true } },
    {
      name: "a redirect to another port",
      location: "http://local-provider.example:8082/v1/models",
      sent: {},
    },
  ])("reports whether $name received the refused credential", async ({ location, sent }) => {
    const fetch = stubFetch(async () => new Response(null, { status: 401 }), "93.184.216.34");
    if (location) {
      fetch.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }));
    }
    await expect(discover({ apiKey: "fixture-key" })).resolves.toEqual({
      kind: "http-error",
      path: "/v1/models",
      status: 401,
      ...sent,
    });
  });
});

type DiscoveryOptions = Partial<
  Omit<Parameters<typeof discoverOpenAICompatibleLocalModels>[0], "rawResult">
>;
function discover(options: DiscoveryOptions) {
  return discoverOpenAICompatibleLocalModels({
    baseUrl,
    label: "llama-server",
    rawResult: true,
    ...options,
  });
}

function infer(allowPrivateNetwork?: boolean) {
  return buildGuardedModelFetch(
    attachModelProviderRequestTransport(model, { allowPrivateNetwork }),
  )(`${baseUrl}/chat/completions`);
}

describe.each([undefined, false, true])("provider network opt-in %s", (allowPrivateNetwork) => {
  const discoverWithPolicy = () => discover({ allowPrivateNetwork, healthPath: "/health" });
  it.each([
    { address: "169.254.1.2", defaultAllowed: false, strictAllowed: false },
    { address: "fe80::12", defaultAllowed: false, strictAllowed: false },
    { address: "169.254.169.254", defaultAllowed: false, strictAllowed: false },
    { address: "100.100.100.200", defaultAllowed: false, strictAllowed: false },
    { address: "fd00:ec2::254", defaultAllowed: false, strictAllowed: false },
    { address: "::ffff:169.254.169.254", defaultAllowed: false, strictAllowed: false },
    { address: "192.168.1.2", defaultAllowed: true, strictAllowed: false },
    { address: "93.184.216.34", defaultAllowed: true, strictAllowed: true },
  ])("admits $address identically for discovery and inference", async (testCase) => {
    const fetch = stubFetch(undefined, testCase.address);
    const allowed =
      allowPrivateNetwork === true ||
      (allowPrivateNetwork === false ? testCase.strictAllowed : testCase.defaultAllowed);

    const discovery = await discoverWithPolicy();
    if (allowed) {
      expect(discovery).toMatchObject({
        kind: "success",
        rows: [{ model: { id: "local-model" } }],
      });
      expect(fetch).toHaveBeenCalledTimes(3);
      fetch.mockClear();
      const response = await infer(allowPrivateNetwork);
      expect(await response.json()).toEqual({ data: [{ id: "local-model" }] });
      expect(fetch).toHaveBeenCalledTimes(1);
    } else {
      expect(discovery).toMatchObject({ kind: "unreachable", error: expect.any(Error) });
      await expect(infer(allowPrivateNetwork)).rejects.toThrow(/private\/internal\/special-use/);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("keeps the inference guard on cross-host redirects during discovery", async () => {
    const fetch = stubFetch(
      async () =>
        new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }),
      "93.184.216.34",
    );

    expect(await discoverWithPolicy()).toMatchObject({ kind: "unreachable" });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear();
    await expect(infer(allowPrivateNetwork)).rejects.toThrow(/not in allowlist/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
