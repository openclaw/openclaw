import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import net, { connect, isIP, type AddressInfo } from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, expect, it, vi } from "vitest";
import { buildMinimaxMusicGenerationProvider } from "./music-generation-provider.js";
import { buildMinimaxVideoGenerationProvider } from "./video-generation-provider.js";

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  resolveApiKeyForProvider: async () => ({ apiKey: "synthetic-minimax-key" }),
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const addresses: Record<string, string | undefined> = {
    "relay.example.test": "127.0.0.1",
    "cdn.example.test": "93.184.216.34",
  };
  const lookup = async (host: string) => {
    const address = addresses[host] ?? host;
    if (isIP(address)) {
      return [{ address, family: isIP(address) }];
    }
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  };
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const closers: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) {
    close();
  }
});

const relay = "https://127.0.0.1:9";
const internal = "https://127.0.0.1:10";
const href = (input: string | URL | Request) => (input instanceof Request ? input.url : `${input}`);

function generate(kind: "video" | "music", resultUrl: string, request = {}) {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (href(input).endsWith("/redirect.mp4")) {
      return new Response(null, { status: 302, headers: { location: `${internal}/x.mp4` } });
    }
    if (href(input) === resultUrl) {
      return new Response("media", {
        headers: { "content-type": kind === "video" ? "video/mp4" : "audio/mpeg" },
      });
    }
    const result = kind === "video" ? { video_url: resultUrl } : { audio_url: resultUrl };
    return Response.json({
      task_id: "t",
      status: "Success",
      base_resp: { status_code: 0 },
      ...result,
    });
  });
  const minimax = {
    baseUrl: relay,
    models: [],
    request: { allowPrivateNetwork: true, ...request },
  };
  const cfg = { models: { providers: { minimax } } } as OpenClawConfig;
  return {
    run: runProvider(kind, cfg),
    urls: () => fetchMock.mock.calls.map(([input]) => href(input)),
  };
}

function runProvider(kind: "video" | "music", cfg: OpenClawConfig) {
  return kind === "video"
    ? buildMinimaxVideoGenerationProvider().generateVideo({
        provider: "minimax",
        model: "MiniMax-Hailuo-2.3",
        prompt: "p",
        cfg,
      })
    : buildMinimaxMusicGenerationProvider().generateMusic({
        provider: "minimax",
        model: "music-2.6",
        prompt: "p",
        cfg,
      });
}

async function listen(handler?: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, port: (server.address() as AddressInfo).port };
}

async function listenRelay(host: string) {
  const requests: string[] = [];
  let origin = "";
  const { port } = await listen((req, res) => {
    const url = req.url ?? "";
    requests.push(url);
    if (url.startsWith("/out/")) {
      if (url.endsWith("moved.mp4")) {
        res.writeHead(302, { location: `${origin}/out/video.mp4` }).end();
        return;
      }
      const hops = Number(/(\d)-hops\.mp4$/.exec(url)?.[1] ?? 0);
      if (hops > 0) {
        const next = req.headers.host === "cdn.example.test" ? origin : "http://cdn.example.test";
        const file = hops > 1 ? `${hops - 1}-hops.mp4` : "video.mp4";
        res.writeHead(302, { location: `${next}/out/${file}` }).end();
        return;
      }
      if (url.endsWith("elsewhere.mp4")) {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/internal.mp4` }).end();
        return;
      }
      res.writeHead(200, { "content-type": "video/mp4" }).end("media");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        task_id: "t",
        status: "Success",
        base_resp: { status_code: 0 },
        video_url: result.url,
        audio_url: result.url,
      }),
    );
  });
  origin = `http://${host}:${port}`;
  const result = { url: "" };
  return { origin, port, requests, result };
}

it.each([
  ["video", `${internal}/video.mp4`, `${internal}/video.mp4`],
  ["video", "http://10.0.0.1/video.mp4", "http://10.0.0.1/video.mp4"],
  ["music", "http://10.0.0.1/track.mp3", "http://10.0.0.1/track.mp3"],
  ["video", "http://93.184.216.34/redirect.mp4", `${internal}/x.mp4`],
  ["video", `${relay}/redirect.mp4`, `${internal}/x.mp4`],
] as const)(
  "blocks %s result %s although the MiniMax relay is trusted",
  async (kind, url, target) => {
    const { run, urls } = generate(kind, url);
    await expect(run).rejects.toMatchObject({ name: "SsrFBlockedError" });
    expect(urls()).not.toContain(target);
  },
);

it.each([
  ["video", "https://93.184.216.34/video.mp4", {}],
  [
    "video",
    "https://93.184.216.34/video.mp4",
    { proxy: { mode: "explicit-proxy", url: "http://127.0.0.1:3128" } },
  ],
  ["video", `${relay}/video.mp4`, {}],
  ["music", `${relay}/track.mp3`, {}],
] as const)("downloads %s result %s with request options %j", async (kind, url, request) => {
  const { run } = generate(kind, url, request);
  const media = [{ buffer: Buffer.from("media") }];
  await expect(run).resolves.toMatchObject(
    kind === "video" ? { videos: media } : { tracks: media },
  );
});

it.each(["video.mp4", "moved.mp4"])(
  "downloads video %s from a relay hostname that resolves to loopback",
  async (file) => {
    const local = await listenRelay("relay.example.test");
    local.result.url = `${local.origin}/out/${file}`;
    const minimax = { baseUrl: local.origin, models: [], request: { allowPrivateNetwork: true } };
    await expect(
      runProvider("video", { models: { providers: { minimax } } } as OpenClawConfig),
    ).resolves.toMatchObject({ videos: [{ buffer: Buffer.from("media") }] });
  },
);

it.each([
  { from: "relay", hops: 1 },
  { from: "relay", hops: 1, noProxy: "relay.example.test" },
  { from: "public", hops: 1 },
  { from: "relay", hops: 3 },
  { from: "relay", hops: 4, error: "Too many redirects (limit: 3)" },
])(
  "follows result redirects between a loopback relay hostname and a public host: %j",
  async (row) => {
    const local = await listenRelay("relay.example.test");
    const start = row.from === "relay" ? local.origin : "http://cdn.example.test";
    local.result.url = `${start}/out/${row.hops}-hops.mp4`;
    if (row.noProxy) {
      for (const name of ["HTTP_PROXY", "http_proxy"]) {
        vi.stubEnv(name, "http://unused-proxy.example.test:3128");
      }
      for (const name of ["NO_PROXY", "no_proxy"]) {
        vi.stubEnv(name, row.noProxy);
      }
    }
    const connectActual = net.connect as (options: net.NetConnectOpts) => net.Socket;
    const hosts: unknown[] = [];
    vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      hosts.push(options.host);
      return connectActual({ host: "127.0.0.1", port: local.port });
    }) as typeof net.connect);
    const minimax = { baseUrl: local.origin, models: [], request: { allowPrivateNetwork: true } };
    const run = runProvider("video", { models: { providers: { minimax } } } as OpenClawConfig);
    if (row.error) {
      await expect(run).rejects.toThrow(row.error);
    } else {
      await expect(run).resolves.toMatchObject({ videos: [{ buffer: Buffer.from("media") }] });
    }
    expect(hosts).toContain("cdn.example.test");
    expect(hosts).not.toContain("unused-proxy.example.test");
  },
);

it("blocks a redirect from a loopback relay hostname to another origin", async () => {
  const local = await listenRelay("relay.example.test");
  local.result.url = `${local.origin}/out/elsewhere.mp4`;
  const minimax = { baseUrl: local.origin, models: [], request: { allowPrivateNetwork: true } };
  await expect(
    runProvider("video", { models: { providers: { minimax } } } as OpenClawConfig),
  ).rejects.toMatchObject({ name: "SsrFBlockedError" });
  expect(local.requests).not.toContain("/internal.mp4");
});

it.each([{}, { allowPrivateNetwork: true }])(
  "leaves result DNS to the environment proxy with request options %j",
  async (request) => {
    const local = await listenRelay("relay.proxy-only.test");
    const proxy = await listen();
    const targets: string[] = [];
    proxy.server.on("connect", (req, socket) => {
      targets.push(req.url ?? "");
      const upstream = connect(local.port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    for (const name of ["HTTP_PROXY", "http_proxy"]) {
      vi.stubEnv(name, `http://127.0.0.1:${proxy.port}`);
    }
    for (const name of ["NO_PROXY", "no_proxy"]) {
      vi.stubEnv(name, "");
    }
    local.result.url = "http://media.proxy-only.test/out/video.mp4";
    const minimax = { baseUrl: local.origin, models: [], request };
    await expect(
      runProvider("video", { models: { providers: { minimax } } } as OpenClawConfig),
    ).resolves.toMatchObject({ videos: [{ buffer: Buffer.from("media") }] });
    expect(targets).toContain("media.proxy-only.test:80");
  },
);
