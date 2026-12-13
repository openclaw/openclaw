// Guards the Prometheus scrape route's own operator.read authorization.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMetricsHarness, withMetricsServer } from "./service.test-helpers.js";

const mockAuthorityState = vi.hoisted(() => ({
  current: undefined as { scopes?: string[] } | undefined,
}));

// mock-isolation: unit-test /api/diagnostics/prometheus scope enforcement via synthetic request authority.
vi.mock("openclaw/plugin-sdk/gateway-request-authority", () => ({
  getGatewayRequestAuthorityV1: () => mockAuthorityState.current,
}));

const markerModel = "scope-guard-marker-model";

async function withScrapeTarget(run: (url: string) => Promise<void>): Promise<void> {
  const metrics = createMetricsHarness();
  metrics.record({
    type: "model.usage",
    agentId: "main",
    provider: "marker-provider",
    model: markerModel,
    usage: { input: 7 },
  });
  await withMetricsServer(metrics, run);
}

describe("metrics HTTP handler scope authorization", () => {
  beforeEach(() => {
    mockAuthorityState.current = { scopes: ["operator.read"] };
  });

  it("rejects a scrape from an authenticated caller whose role has no operator.read", async () => {
    mockAuthorityState.current = { scopes: [] };
    await withScrapeTarget(async (url) => {
      const response = await fetch(url);
      const body = await response.text();
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(body).toBe("missing scope: operator.read");
      expect(body).not.toContain(markerModel);
    });
  });

  it("rejects a HEAD probe without operator.read so the document size stays private", async () => {
    mockAuthorityState.current = { scopes: [] };
    await withScrapeTarget(async (url) => {
      const response = await fetch(url, { method: "HEAD" });
      expect(response.status).toBe(403);
      expect(response.headers.get("content-type")).toContain("text/plain");
    });
  });

  it("rejects a scrape when no gateway request scope is present", async () => {
    mockAuthorityState.current = undefined;
    await withScrapeTarget(async (url) => {
      const response = await fetch(url);
      expect(response.status).toBe(403);
      const body = await response.text();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(body).toBe("missing scope: operator.read");
      expect(body).not.toContain(markerModel);
    });
  });

  it("rejects a scrape from an operator with only operator.approvals", async () => {
    mockAuthorityState.current = { scopes: ["operator.approvals"] };
    await withScrapeTarget(async (url) => {
      const response = await fetch(url);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("missing scope: operator.read");
    });
  });

  it.each(["operator.read", "operator.write", "operator.admin"])(
    "allows GET and HEAD with %s",
    async (scope) => {
      mockAuthorityState.current = { scopes: [scope] };
      await withScrapeTarget(async (url) => {
        const getRes = await fetch(url);
        const body = await getRes.text();
        const authorizedLength = Buffer.byteLength(body);
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get("content-type")).toContain("text/plain");
        expect(body).toContain(markerModel);
        expect(getRes.headers.get("content-length")).toBe(String(authorizedLength));

        const headRes = await fetch(url, { method: "HEAD" });
        expect(headRes.status).toBe(200);
        expect(await headRes.text()).toBe("");
        expect(headRes.headers.get("content-length")).toBe(String(authorizedLength));
      });
    },
  );

  it.each([
    { caller: "a caller with operator.approvals", authority: { scopes: ["operator.approvals"] } },
    { caller: "a caller without gateway request authority", authority: undefined },
  ])("rejects HEAD from $caller without leaking the metrics length", async ({ authority }) => {
    await withScrapeTarget(async (url) => {
      const getRes = await fetch(url);
      expect(getRes.status).toBe(200);
      const authorizedLength = Buffer.byteLength(await getRes.text());

      mockAuthorityState.current = authority;
      const headRes = await fetch(url, { method: "HEAD" });
      expect(headRes.status).toBe(403);
      expect(headRes.headers.get("cache-control")).toBe("no-store");
      expect(await headRes.text()).toBe("");
      const contentLength = headRes.headers.get("content-length");
      const errorLength = String(Buffer.byteLength("missing scope: operator.read"));
      expect([null, errorLength]).toContain(contentLength);
      expect(contentLength).not.toBe(String(authorizedLength));
    });
  });
});
