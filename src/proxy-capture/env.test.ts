// Proxy capture env tests cover environment variable generation for capture sessions.
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEnvHttpProxyUrl } from "../infra/net/proxy-env.js";
import {
  applyDebugProxyEnv,
  readDebugProxyChildUpstreamEnv,
  resolveDebugProxySettings,
  resolveEffectiveDebugProxyUrl,
} from "./env.js";

it.each(["HTTPS_PROXY", "https_proxy"])("retains the inherited %s for guarded requests", (key) => {
  const upstream = "http://upstream.example.test:8080";
  const wrapper = applyDebugProxyEnv(
    { [key]: upstream },
    {
      proxyUrl: "http://127.0.0.1:7799",
      sessionId: "proxy-run",
      certDir: "/fixture/certs",
    },
  );
  const env = readDebugProxyChildUpstreamEnv({
    ...wrapper,
    OPENCLAW_DEBUG_PROXY_URL: "http://openclaw-capture:fixture@127.0.0.1:7799/",
  });
  expect(wrapper.HTTPS_PROXY).toBe("http://127.0.0.1:7799");
  expect(env).toBeDefined();
  expect(resolveEnvHttpProxyUrl("https", env)).toBe(upstream);
});

it.each([false, true])(
  "restores distinct upstreams unless the handoff is malformed (%s)",
  (malformed) => {
    const http = "http://plain.example.test:8080";
    const https = "http://secure.example.test:8081";
    const wrapped = applyDebugProxyEnv(
      { HTTP_PROXY: http, HTTPS_PROXY: https },
      { proxyUrl: "http://127.0.0.1:7799", sessionId: "proxy-run", certDir: "/fixture/certs" },
    );
    const env = readDebugProxyChildUpstreamEnv({
      ...wrapped,
      OPENCLAW_DEBUG_PROXY_URL: "http://openclaw-capture:fixture@127.0.0.1:7799/",
      ...(malformed ? { OPENCLAW_DEBUG_PROXY_UPSTREAM: "[" } : {}),
    });
    expect(env).toBeDefined();
    expect(resolveEnvHttpProxyUrl("http", env)).toBe(malformed ? undefined : http);
    expect(resolveEnvHttpProxyUrl("https", env)).toBe(malformed ? undefined : https);
  },
);

it.each([
  ["127.0.0.1", undefined, undefined],
  ["127.0.0.2", "http://127.0.0.2:7799", undefined],
  ["localhost.", "http://upstream.example.test:8080", "http://upstream.example.test:8080"],
  ["[0:0:0:0:0:0:0:1]", "http://[::1]:8080", "http://[::1]:8080"],
])("strips all aliases of the wrapper at %s", (host, upstream, expected) => {
  const proxyUrl = "http://" + host + ":7799";
  const wrapped = applyDebugProxyEnv(
    { HTTPS_PROXY: upstream },
    {
      proxyUrl,
      sessionId: "proxy-run",
      certDir: "/fixture/certs",
    },
  );
  const endpoint = new URL(proxyUrl);
  endpoint.username = "openclaw-capture";
  endpoint.password = "fixture";
  const env = readDebugProxyChildUpstreamEnv({
    ...wrapped,
    // Simulate the aliases returned by Windows process.env.
    http_proxy: wrapped.HTTP_PROXY,
    https_proxy: wrapped.HTTPS_PROXY,
    OPENCLAW_DEBUG_PROXY_URL: endpoint.href,
  });
  expect(env).toBeDefined();
  expect(resolveEnvHttpProxyUrl("http", env)).toBeUndefined();
  expect(resolveEnvHttpProxyUrl("https", env)).toBe(expected);
});

const OPENCLAW_DEBUG_PROXY_ENABLED = "OPENCLAW_DEBUG_PROXY_ENABLED";
const OPENCLAW_DEBUG_PROXY_SESSION_ID = "OPENCLAW_DEBUG_PROXY_SESSION_ID";

describe("resolveDebugProxySettings", () => {
  it("keeps an implicit debug proxy session id stable within one process", () => {
    const env = {
      [OPENCLAW_DEBUG_PROXY_ENABLED]: "1",
    } satisfies NodeJS.ProcessEnv;

    const first = resolveDebugProxySettings(env);
    const second = resolveDebugProxySettings(env);

    expect(first.sessionId).toBe(second.sessionId);
  });

  it("prefers an explicit session id from the environment", () => {
    const settings = resolveDebugProxySettings({
      [OPENCLAW_DEBUG_PROXY_ENABLED]: "1",
      [OPENCLAW_DEBUG_PROXY_SESSION_ID]: "session-explicit",
    });

    expect(settings.sessionId).toBe("session-explicit");
  });
});

describe("resolveEffectiveDebugProxyUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("does not discover capture paths while disabled and retains configured URL precedence", () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv(OPENCLAW_DEBUG_PROXY_ENABLED, "0");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_URL", "http://ambient.example.test:8080");
    const existsSync = vi.spyOn(fs, "existsSync");

    expect(resolveEffectiveDebugProxyUrl()).toBeUndefined();
    expect(resolveEffectiveDebugProxyUrl(" http://configured.example.test:8080 ")).toBe(
      "http://configured.example.test:8080",
    );
    expect(existsSync).not.toHaveBeenCalled();

    vi.stubEnv(OPENCLAW_DEBUG_PROXY_ENABLED, "1");
    expect(resolveEffectiveDebugProxyUrl()).toBe("http://ambient.example.test:8080");
    expect(resolveEffectiveDebugProxyUrl("http://configured.example.test:8080")).toBe(
      "http://configured.example.test:8080",
    );
    vi.stubEnv(OPENCLAW_DEBUG_PROXY_ENABLED, "0");
    expect(resolveEffectiveDebugProxyUrl()).toBeUndefined();
  });
});
