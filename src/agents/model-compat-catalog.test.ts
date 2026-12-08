import { describe, expect, it } from "vitest";
import {
  modelTransportRoutesMatch,
  resolveUniqueCatalogModelRoute,
  withCatalogAlternateBaseUrls,
} from "./model-compat-catalog.js";
import { resolveCatalogOwnedModelCompat } from "./model-thinking-compat.js";

describe("catalog-owned model compat", () => {
  const catalogRoute = {
    api: "openai-responses",
    baseUrl: "https://api.example.test/v1/",
  };
  const catalogCompat = { supportsTools: true, supportsTemperature: false };

  it("uses catalog capabilities when config keeps the catalog route", () => {
    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute,
        catalogCompat,
        configuredRoute: {
          api: "openai-responses",
          baseUrl: "https://api.example.test/v1",
        },
        configuredCompat: { supportsTools: false, supportsTemperature: true },
      }),
    ).toEqual(catalogCompat);
  });

  it("keeps thinking-profile settings config states on the catalog route", () => {
    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute,
        catalogCompat: { ...catalogCompat, defaultThinkingLevel: "high", adaptiveThinking: true },
        configuredRoute: catalogRoute,
        configuredCompat: { defaultThinkingLevel: "low" },
      }),
    ).toEqual({ ...catalogCompat, defaultThinkingLevel: "low", adaptiveThinking: true });
  });

  it("uses configured capabilities only when config selects a custom route", () => {
    const configuredCompat = { supportsTools: false };

    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute,
        catalogCompat,
        configuredRoute: { baseUrl: "http://127.0.0.1:9000/v1" },
        configuredCompat,
      }),
    ).toEqual(configuredCompat);
  });

  it("treats missing configured route fields and trailing slashes as the catalog route", () => {
    expect(modelTransportRoutesMatch(catalogRoute, {})).toBe(true);
    expect(modelTransportRoutesMatch(catalogRoute, { api: " ", baseUrl: "  " })).toBe(true);
    expect(
      modelTransportRoutesMatch(catalogRoute, {
        api: "OPENAI-RESPONSES",
        baseUrl: "https://api.example.test/v1",
      }),
    ).toBe(true);
  });

  it("requires one matching physical route before destructive cleanup", () => {
    const routeA = {
      api: "openai-responses",
      baseUrl: "https://route-a.example.test/v1",
    };
    const routeB = {
      api: "openai-completions",
      baseUrl: "https://route-b.example.test/v1",
    };

    expect(resolveUniqueCatalogModelRoute([routeA, routeB], {})).toBeUndefined();
    expect(resolveUniqueCatalogModelRoute([routeA, routeB], routeA)).toBe(routeA);
    const anthropicRoute = {
      api: "anthropic-messages",
      baseUrl: "https://route-a.example.test",
    };
    expect(
      resolveUniqueCatalogModelRoute(
        [anthropicRoute, { ...anthropicRoute, baseUrl: `${anthropicRoute.baseUrl}/v1` }],
        anthropicRoute,
      ),
    ).toBeUndefined();
  });

  it("matches declared alternateBaseUrls on the same api without leaking to proxies", () => {
    const nativeUrls = ["https://api.example.test/v1", "https://api.example.cn/v1"];
    const regionalCatalogRoute = withCatalogAlternateBaseUrls(catalogRoute, nativeUrls);
    // Alternate endpoints inherit missing catalog compat while preserving authored overrides.
    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute: regionalCatalogRoute,
        catalogCompat,
        configuredRoute: { api: "openai-responses", baseUrl: "https://api.example.cn/v1/" },
        configuredCompat: { supportsTools: false },
      }),
    ).toEqual({ supportsTools: false, supportsTemperature: false });
    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute: regionalCatalogRoute,
        catalogCompat,
        configuredRoute: { api: "openai-responses", baseUrl: "https://api.example.cn/v1/" },
      }),
    ).toEqual(catalogCompat);
    // Primary route keeps atomic catalog ownership for non-thinking compat fields.
    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute: regionalCatalogRoute,
        catalogCompat,
        configuredRoute: { api: "openai-responses", baseUrl: "https://api.example.test/v1" },
        configuredCompat: { supportsTools: false },
      }),
    ).toEqual(catalogCompat);
    expect(
      modelTransportRoutesMatch(regionalCatalogRoute, {
        api: "openai-completions",
        baseUrl: "https://api.example.cn/v1",
      }),
    ).toBe(false);
    // Destructive cleanup (Doctor) stays bound to exact primary routes, not alternates.
    expect(
      resolveUniqueCatalogModelRoute([regionalCatalogRoute], {
        api: "openai-responses",
        baseUrl: "https://api.example.test/v1",
      }),
    ).toBe(regionalCatalogRoute);
    expect(
      resolveUniqueCatalogModelRoute([regionalCatalogRoute], {
        api: "openai-responses",
        baseUrl: "https://api.example.cn/v1",
      }),
    ).toBeUndefined();
    // Symmetric when the catalog row itself came from the regional endpoint, while still
    // preserving authored overrides on that alternate endpoint.
    const cnRoute = withCatalogAlternateBaseUrls(
      { api: "openai-responses", baseUrl: "https://api.example.cn/v1" },
      nativeUrls,
    );
    expect(modelTransportRoutesMatch(cnRoute, catalogRoute)).toBe(true);
    expect(
      resolveCatalogOwnedModelCompat({
        catalogRoute: cnRoute,
        catalogCompat: { codeMode: "preferred", supportsTemperature: false },
        configuredRoute: { api: "openai-responses", baseUrl: "https://api.example.cn/v1" },
        configuredCompat: { codeMode: "capable" },
      }),
    ).toEqual({ codeMode: "capable", supportsTemperature: false });
    // Model-level API overrides never inherit provider alternateBaseUrls bound to another API.
    const apiOverridden = withCatalogAlternateBaseUrls(
      { api: "anthropic-messages", baseUrl: "https://api.example.test/v1" },
      { api: "openai-responses", baseUrls: nativeUrls },
    );
    expect(apiOverridden.alternateBaseUrls).toBeUndefined();
    expect(
      modelTransportRoutesMatch(apiOverridden, {
        api: "anthropic-messages",
        baseUrl: "https://api.example.cn/v1",
      }),
    ).toBe(false);
    // Custom/proxy routes never borrow native alternates.
    const proxyRoute = withCatalogAlternateBaseUrls(
      { api: "openai-responses", baseUrl: "https://proxy.example.test/v1" },
      nativeUrls,
    );
    expect(proxyRoute.alternateBaseUrls).toBeUndefined();
    expect(modelTransportRoutesMatch(proxyRoute, { baseUrl: "https://api.example.cn/v1" })).toBe(
      false,
    );
  });
});
