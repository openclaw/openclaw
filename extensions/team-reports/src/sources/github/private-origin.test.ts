import {
  type fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { expect, it, vi } from "vitest";
import type { SourceStatus } from "../../types.js";
import { readApiResponse } from "../http.js";
import { createGithubSource } from "./index.js";
import { config, json, logger } from "./responses.fixtures.js";

const network = vi.hoisted(() => ({
  address: "10.20.30.40",
  fetch: vi.fn<NonNullable<Parameters<typeof fetchWithSsrFGuard>[0]["fetchImpl"]>>(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (options: Parameters<typeof actual.fetchWithSsrFGuard>[0]) =>
      actual.fetchWithSsrFGuard({
        ...options,
        lookupFn: async () => [{ address: network.address, family: 4 }],
        fetchImpl: network.fetch,
      }),
  };
});

it("loads only the configured private GitHub origin without leaking authorization", async () => {
  const base = "https://ghe.internal:8443/api/v3";
  const cfg = { ...config, apiBaseUrl: base };
  const source = createGithubSource({ logger });
  const status = (): SourceStatus => ({ ok: true, warnings: [], stats: { apiCalls: 0 } });
  const policy = ssrfPolicyFromHttpBaseUrlAllowedOrigin(base);
  network.fetch.mockImplementation(async () => json([{ login: "builder" }]));
  try {
    expect(await source.loadRoster(cfg)).toMatchObject({
      people: [{ github: ["builder"] }],
      status: { ok: true },
    });
    expect(
      (await source.loadRoster({ ...cfg, apiBaseUrl: "https://api.github.com" })).status.ok,
    ).toBe(true);
    network.fetch.mockClear();
    for (const url of [
      base,
      "https://10.20.30.41/api/v3",
      "https://sibling.internal/api/v3",
      "https://ghe.internal:9443/api/v3",
    ]) {
      await expect(
        readApiResponse(url, {}, status(), url === base ? undefined : policy),
      ).rejects.toMatchObject({ name: "SsrFBlockedError" });
    }
    for (const address of ["169.254.169.254", "100.100.100.200", "127.0.0.1"]) {
      network.address = address;
      expect((await source.loadRoster(cfg)).status.ok).toBe(false);
    }
    expect(network.fetch).not.toHaveBeenCalled();
    network.address = "10.20.30.40";
    for (const target of [
      "https://sibling.internal/api/v3/members",
      "https://ghe.internal:9443/api/v3/members",
      "https://ghe.internal:8443/outside",
    ]) {
      for (const redirect of [true, false]) {
        network.fetch.mockClear();
        network.fetch.mockResolvedValue(
          redirect
            ? new Response(null, { status: 302, headers: { location: target } })
            : json([{ login: "builder" }], { link: "<" + target + '>; rel="next"' }),
        );
        expect((await source.loadRoster(cfg)).status.ok).toBe(false);
        expect(network.fetch.mock.calls.map(([url]) => url)).toEqual([
          base + "/orgs/example/teams/builders/members?per_page=100",
        ]);
      }
    }
  } finally {
    network.address = "10.20.30.40";
    network.fetch.mockReset();
  }
});
