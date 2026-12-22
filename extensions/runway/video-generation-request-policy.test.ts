import {
  capturePluginRegistration,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import * as providerHttp from "openclaw/plugin-sdk/provider-http";
import type { OpenClawConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as ssrf from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createProxyRequestModelProviderConfig } from "../test-support/model-provider-config.test-support.js";
import plugin from "./index.js";

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  resolveApiKeyForProvider: async () => ({ apiKey: "synthetic-runway-key" }),
}));

afterEach(() => vi.restoreAllMocks());

const provider = requireRegisteredProvider(
  capturePluginRegistration(plugin).videoGenerationProviders,
  "runway",
);

function generateVideo(cfg: OpenClawConfig) {
  return provider.generateVideo({ provider: "runway", model: "gen4.5", prompt: "lobster", cfg });
}

function privateNetworkConfig(
  allowPrivateNetwork: boolean,
  baseUrl = "https://api.dev.runwayml.com",
) {
  return {
    models: { providers: { runway: { baseUrl, models: [], request: { allowPrivateNetwork } } } },
  };
}

async function expectBlocked(cfg: OpenClawConfig) {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unguarded fetch"));
  await expect(generateVideo(cfg)).rejects.toMatchObject({ name: "SsrFBlockedError" });
  expect(fetchMock).not.toHaveBeenCalled();
}

it("applies configured request policy to the submitted Runway task", async () => {
  const intercepted = new Error("synthetic submission intercepted");
  const postJsonResponseMock = vi
    .spyOn(providerHttp, "postJsonResponse")
    .mockRejectedValue(intercepted);

  await expect(
    generateVideo(createProxyRequestModelProviderConfig("runway", "https://runway.example.test")),
  ).rejects.toBe(intercepted);

  expect(postJsonResponseMock).toHaveBeenCalledOnce();
  const request = postJsonResponseMock.mock.calls[0]?.[0];
  assert(request);
  expect(request).toMatchObject({
    url: "https://runway.example.test/v1/text_to_video",
    allowPrivateNetwork: true,
    dispatcherPolicy: { mode: "explicit-proxy", proxyUrl: "http://proxy.example:8080" },
  });
  expect(Object.fromEntries(new Headers(request.headers))).toMatchObject({
    authorization: "Bearer synthetic-runway-key",
    "content-type": "application/json",
    "x-runway-version": "2024-11-06",
    "x-relay": "synthetic-route",
  });
});

it("denies private polling without needing a proxy override", async () => {
  vi.spyOn(providerHttp, "postJsonResponse").mockResolvedValue({ id: "synthetic-task" });
  await expectBlocked(privateNetworkConfig(false, "http://127.0.0.1:9"));
});

it.each([
  ["gen4_aleph", "inputVideos", "video/webm", "input.webm", "video_to_video", "videoUri"],
  ["gen4.5", "inputImages", "image/png", "input.png", "image_to_video", "promptImage"],
] as const)("uploads large %s inputs", async (model, input, mimeType, filename, path, field) => {
  const buffer = Buffer.alloc(4 * 1024 * 1024, 0x75);
  const uploadUrl = "https://storage.example.com/upload";
  const runwayUri = "runway://test-upload";
  const submitted = new Error("submission intercepted");
  const api = vi
    .spyOn(providerHttp, "postJsonResponse")
    .mockResolvedValueOnce({ uploadUrl, fields: { policy: "signed-policy" }, runwayUri })
    .mockRejectedValueOnce(submitted);
  const storage = vi.spyOn(ssrf, "fetchWithSsrFGuard").mockResolvedValue({
    response: new Response(null, { status: 204 }),
    finalUrl: uploadUrl,
    release: async () => {},
  });
  await expect(
    provider.generateVideo({
      provider: "runway",
      model,
      prompt: "lobster",
      cfg: {
        models: {
          providers: {
            runway: {
              baseUrl: "https://api.dev.runwayml.com",
              models: [],
              request: {
                proxy: { mode: "env-proxy", tls: { ca: "test-proxy-ca" } },
                tls: { serverName: "runway-api.test" },
              },
            },
          },
        },
      },
      [input]: [{ buffer, mimeType }],
    }),
  ).rejects.toBe(submitted);
  expect(api.mock.calls[0]?.[0]).toMatchObject({
    url: "https://api.dev.runwayml.com/v1/uploads",
    body: { filename, type: "ephemeral" },
  });
  const request = storage.mock.calls[0]?.[0];
  expect(request).toMatchObject({ url: uploadUrl, init: { method: "POST" } });
  expect(request?.dispatcherPolicy).toEqual({
    mode: "env-proxy",
    proxyTls: { ca: "test-proxy-ca" },
  });
  expect(new Headers(request?.init?.headers).has("authorization")).toBe(false);
  const form = request?.init?.body;
  assert(form instanceof FormData);
  expect([...form.keys()]).toEqual(["policy", "file"]);
  expect(form.get("policy")).toBe("signed-policy");
  const file = form.get("file");
  assert(file instanceof File);
  expect(file.type).toBe(mimeType);
  expect(Buffer.from(await file.arrayBuffer()).equals(buffer)).toBe(true);
  expect(api.mock.calls[1]?.[0]).toMatchObject({
    url: `https://api.dev.runwayml.com/v1/${path}`,
    body: { [field]: runwayUri },
  });
});

it("does not send a local clip to a private upload URL or submit an edit after rejection", async () => {
  const api = vi.spyOn(providerHttp, "postJsonResponse").mockResolvedValue({
    uploadUrl: "https://127.0.0.1:9/upload",
    runwayUri: "runway://test-upload",
    fields: {},
  });
  const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unguarded fetch"));
  await expect(
    provider.generateVideo({
      provider: "runway",
      model: "gen4_aleph",
      prompt: "lobster",
      cfg: privateNetworkConfig(true),
      inputVideos: [{ buffer: Buffer.alloc(4 * 1024 * 1024), mimeType: "video/mp4" }],
    }),
  ).rejects.toMatchObject({ name: "SsrFBlockedError" });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledOnce();
});

it.each(["http://127.0.0.1:9/video.mp4", "http://10.0.0.1/video.mp4"])(
  "blocks private result URL %s even when task trust allows private hosts",
  async (url) => {
    vi.spyOn(providerHttp, "postJsonResponse").mockResolvedValue({ id: "synthetic-task" });
    vi.spyOn(providerHttp, "pollProviderOperationJson").mockResolvedValue({
      status: "SUCCEEDED",
      output: [url],
    });
    await expectBlocked(privateNetworkConfig(true));
  },
);
