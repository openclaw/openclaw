import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
  /** What the name servers of the network answer. */
  dns: {} as Record<string, string>,
  /** Names only this computer knows, such as those in its hosts file. */
  hostsFile: {} as Record<string, string>,
  /** The certificate name each reachable address presents. */
  answering: {} as Record<string, string>,
  connections: 0,
}));

function resolveFrom(...tables: Record<string, string>[]) {
  return async (host: string) => {
    const address = tables.map((table) => table[host] ?? table["*"]).find(Boolean);
    if (!address) {
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    }
    return address;
  };
}

function connect({ host }: { host: string }) {
  network.connections += 1;
  const name = network.answering[host];
  const socket = Object.assign(new EventEmitter(), {
    destroy: () => {},
    getPeerCertificate: () => ({ subject: {}, subjectaltname: `DNS:${name}` }),
  });
  queueMicrotask(() => {
    if (name) {
      socket.emit("connect");
      socket.emit("secureConnect");
    } else {
      socket.emit("error", new Error("unreachable"));
    }
  });
  return socket;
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
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  connect,
}));
vi.mock("node:tls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:tls")>()),
  connect,
}));

const { isNetworkOffline } = await import("./network-offline.js");

const MODEL = "models.example.test";
const online = {
  dns: { [MODEL]: "44.0.0.10", "docs.openclaw.ai": "44.0.0.20", "github.com": "44.0.0.30" },
  hostsFile: {},
  answering: { "44.0.0.10": MODEL, "44.0.0.20": "docs.openclaw.ai", "44.0.0.30": "github.com" },
};

beforeEach(() => {
  vi.unstubAllEnvs();
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    vi.stubEnv(name, "");
  }
  Object.assign(network, structuredClone(online), { connections: 0 });
});

it.each([
  ["the internet is gone but the router still answers names", { answering: {} }, true],
  [
    "the router answers every name with its own page",
    { dns: { "*": "192.168.7.1" }, answering: { "192.168.7.1": "router.lan" } },
    true,
  ],
  ["only the provider is down", { answering: { "44.0.0.30": "github.com" } }, false],
  ["only the provider can be reached", { answering: { "44.0.0.10": MODEL } }, false],
  [
    "the model is on the local network",
    { dns: { ...online.dns, [MODEL]: "192.168.7.5" }, answering: {} },
    false,
  ],
  [
    "only this computer knows the local model's name",
    { dns: {}, hostsFile: { [MODEL]: "192.168.7.5" }, answering: {} },
    false,
  ],
])("judges the network when %s", async (_name, state, offline) => {
  Object.assign(network, state);
  await expect(isNetworkOffline(`https://${MODEL}/v1`)).resolves.toBe(offline);
});

it("never contacts another host for a model on this computer", async () => {
  Object.assign(network, { dns: {}, answering: {} });
  await expect(isNetworkOffline("http://127.0.0.1:11434")).resolves.toBe(false);
  await expect(isNetworkOffline("http://localhost:11434")).resolves.toBe(false);
  expect(network.connections).toBe(0);
});
