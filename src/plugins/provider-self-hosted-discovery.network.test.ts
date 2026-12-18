import type { LookupAddress } from "node:dns";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import tls from "node:tls";
import { Agent, EnvHttpProxyAgent, ProxyAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { attachModelProviderRequestTransport } from "../agents/provider-request-config.js";
import { closeProviderTransportDispatcherPool } from "../agents/provider-transport-dispatcher-pool.js";
import { buildGuardedModelFetch } from "../agents/provider-transport-fetch.js";
import { PROXY_FIXTURE_CERTIFICATE, PROXY_FIXTURE_KEY } from "../test-helpers/proxy-tls-fixture.js";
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

const model = {
  ...PROVIDER_RUNTIME_TEST_MODEL,
  id: "local-model",
  provider: "llama-cpp",
  api: "openai-completions" as const,
  baseUrl: "http://local-provider.example:8081/v1",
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
});

type DiscoveryOptions = Partial<
  Omit<Parameters<typeof discoverOpenAICompatibleLocalModels>[0], "rawResult">
>;
function discover(options: DiscoveryOptions) {
  return discoverOpenAICompatibleLocalModels({
    baseUrl: model.baseUrl,
    label: "llama-server",
    rawResult: true,
    ...options,
  });
}

function infer(allowPrivateNetwork?: boolean) {
  return buildGuardedModelFetch(
    attachModelProviderRequestTransport(model, { allowPrivateNetwork }),
  )(`${model.baseUrl}/chat/completions`);
}

it("checks IPv4 when a single-label server resolves only to unscoped link-local IPv6", async () => {
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("no_proxy", "*");
  const requests: string[] = [];
  const server = createHttpServer((request, response) => {
    requests.push(request.url ?? "");
    respondJson(response, { data: [{ id: "local-model" }] });
  });
  const origin = await listenLoopback(server);
  const baseUrl = origin.replace("127.0.0.1", "inference") + "/v1";
  try {
    const linkLocal = [{ address: "fe80::1", family: 6 }];
    lookupMock
      .mockResolvedValueOnce(linkLocal)
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    expect(
      await discover({ baseUrl, allowPrivateNetwork: true, discoverRuntimeContext: false }),
    ).toMatchObject({
      kind: "success",
      modelIds: ["local-model"],
    });
    expect(lookupMock).toHaveBeenLastCalledWith("inference", { all: true, family: 4 });

    lookupMock
      .mockResolvedValueOnce(linkLocal)
      .mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    const send = buildGuardedModelFetch({ ...model, baseUrl });
    await expect(send(baseUrl + "/chat/completions")).rejects.toThrow(
      /private\/internal\/special-use/,
    );
    expect(lookupMock).toHaveBeenCalledTimes(4);
    expect(requests).toEqual(["/v1/models"]);
  } finally {
    await closeHttpServer(server);
  }
});

it("keeps the default trust store when a provider also resolves to a public address", async () => {
  vi.stubEnv("NODE_USE_SYSTEM_CA", undefined);
  vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
  const roots = vi.spyOn(tls, "getCACertificates");
  const fetch = stubFetch();
  lookupMock.mockResolvedValue([
    { address: "10.0.0.2", family: 4 },
    { address: "93.184.216.34", family: 4 },
  ]);
  const result = await discover({
    baseUrl: "https://provider.example/v1",
    discoverRuntimeContext: false,
  });
  expect(result.kind).toBe("success");
  expect(fetch).toHaveBeenCalledOnce();
  expect(roots).not.toHaveBeenCalledWith("system");
});

it("uses system trust for local HTTPS discovery and inference without disabling verification", async () => {
  vi.stubEnv("NODE_USE_SYSTEM_CA", undefined);
  vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("no_proxy", "*");
  lookupMock.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
  const defaults = tls.getCACertificates("default");
  const roots: string[] = [];
  vi.spyOn(tls, "getCACertificates").mockImplementation((type) =>
    type === "system" ? roots : defaults,
  );
  const server = createServer(
    { cert: PROXY_FIXTURE_CERTIFICATE, key: PROXY_FIXTURE_KEY },
    (_request, response) => respondJson(response, { data: [{ id: "local-model" }] }),
  );
  const origin = await listenLoopback(server, "https");
  const baseUrl = origin + "/v1";
  const list = () => discover({ baseUrl, healthPath: "/health", discoverRuntimeContext: false });
  try {
    const untrusted = { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } };
    expect(await list()).toMatchObject({ kind: "unreachable", error: untrusted });
    roots.push(PROXY_FIXTURE_CERTIFICATE);
    expect(await list()).toMatchObject({ kind: "success", modelIds: ["local-model"] });
    const send = buildGuardedModelFetch({ ...model, baseUrl });
    const response = await send(baseUrl + "/chat/completions");
    expect(await response.json()).toEqual({ data: [{ id: "local-model" }] });

    const wrongHost = baseUrl.replace("127.0.0.1", "localhost");
    expect(await discover({ baseUrl: wrongHost, discoverRuntimeContext: false })).toMatchObject({
      kind: "unreachable",
      error: { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } },
    });

    for (const options of [
      "--use_bundled_ca",
      "--no_use_system_ca",
      '--trace-warnings "--use_bundled-ca"',
      "--no-use_system-ca=true",
    ]) {
      vi.stubEnv("NODE_OPTIONS", options);
      await expect(send(baseUrl + "/chat/completions"), options).rejects.toMatchObject(untrusted);
    }

    vi.stubEnv("NODE_OPTIONS", "--trace-warnings");
    const originalArgs = process.execArgv;
    try {
      process.execArgv = [...originalArgs, "--no_use-system_ca"];
      expect(await list()).toMatchObject({ kind: "unreachable", error: untrusted });
    } finally {
      process.execArgv = originalArgs;
    }
    expect(await list()).toMatchObject({ kind: "success" });

    vi.stubEnv("NODE_USE_SYSTEM_CA", "0");
    await expect(send(baseUrl + "/chat/completions")).rejects.toMatchObject(untrusted);
  } finally {
    await closeHttpServer(server);
  }
});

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
