import { afterEach, beforeEach, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
  dns: {} as Record<string, string>,
  hostsFile: {} as Record<string, string>,
  answering: [] as string[],
  silent: false,
}));
const timeoutWarning = vi.hoisted(() => vi.fn());

function resolveFrom(...tables: Record<string, string>[]) {
  return async (host: string) => {
    const address = tables.map((table) => table[host] ?? table["*"]).find(Boolean);
    if (!address) {
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    }
    return address;
  };
}

// mock-isolation: the machine running the tests cannot be taken offline.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async (host: string) => [
    { address: await resolveFrom(network.hostsFile, network.dns)(host), family: 4 },
  ],
  Resolver: class {
    cancel() {}
    resolve4 = async (host: string) => [await resolveFrom(network.dns)(host)];
    resolve6 = async () => [];
  },
}));

// mock-isolation: observe fetch timeout warnings without a real log sink.
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) =>
      name === "fetch-timeout"
        ? { ...actual.createSubsystemLogger(name), warn: timeoutWarning }
        : actual.createSubsystemLogger(name),
  };
});

const { isNetworkOffline } = await import("./network-offline.js");

const MODEL = "models.example.test";
const online = {
  dns: { [MODEL]: "44.0.0.10", "docs.openclaw.ai": "44.0.0.20", "github.com": "44.0.0.30" },
  hostsFile: {},
  answering: [MODEL, "docs.openclaw.ai", "github.com"],
  silent: false,
};
const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (network.silent) {
    return await new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (!network.answering.includes(hostname) && !network.answering.includes("*")) {
    throw new TypeError("fetch failed");
  }
  return new Response(null, { status: 404 });
});

beforeEach(() => {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    vi.stubEnv(name, "");
  }
  vi.stubGlobal("fetch", request);
  request.mockClear();
  timeoutWarning.mockClear();
  Object.assign(network, structuredClone(online));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  ["the internet is gone but the router still answers names", { answering: [] }, true],
  [
    "the router answers every name with its own page",
    { dns: { "*": "192.168.7.1" }, answering: ["*"] },
    true,
  ],
  ["only the provider is down", { answering: ["github.com"] }, false],
  [
    "only the provider can be reached, by a name only this computer knows",
    { dns: {}, hostsFile: { [MODEL]: "44.0.0.10" }, answering: [MODEL] },
    false,
  ],
  [
    "a VPN gives every name an address of its own",
    { dns: { "*": "198.18.0.5" }, answering: ["github.com"] },
    false,
  ],
  [
    "the model is on the local network",
    { dns: { ...online.dns, [MODEL]: "192.168.7.5" }, answering: [] },
    false,
  ],
  [
    "only this computer knows the local model's name",
    { dns: {}, hostsFile: { [MODEL]: "192.168.7.5" }, answering: [] },
    false,
  ],
  [
    "the local model's name has a local IPv6 address",
    { hostsFile: { [MODEL]: "fd12:3456::5" }, answering: [] },
    false,
  ],
  [
    "a VPN gives every name a local IPv6 address of its own",
    { dns: { "*": "fd12:3456::9" }, answering: [] },
    true,
  ],
])("judges the network when %s", async (_name, state, offline) => {
  Object.assign(network, state);
  await expect(isNetworkOffline(`https://${MODEL}/v1`)).resolves.toBe(offline);
});

it("checks a silent network without a warning for each request", async () => {
  network.silent = true;
  await expect(isNetworkOffline(`https://${MODEL}/v1`)).resolves.toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
  expect(timeoutWarning).not.toHaveBeenCalled();
});

it("asks only for headers and sends nothing about the model request", async () => {
  await isNetworkOffline(`https://${MODEL}/v1?key=secret`);
  for (const [url, init] of request.mock.calls) {
    expect(init).toMatchObject({ method: "HEAD" });
    expect(new Request(url).url).not.toMatch(/v1|secret/);
  }
});

it.each([
  "https://127.0.0.1:11434",
  "https://localhost:11434",
  "https://192.168.7.5:8080",
  "https://[fd12:3456::5]:8080",
  `http://${MODEL}`,
])("does not wait or contact another host for a model at %s", async (url) => {
  Object.assign(network, { dns: {}, answering: [] });
  await expect(isNetworkOffline(url)).resolves.toBe(false);
  expect(request).not.toHaveBeenCalled();
});
