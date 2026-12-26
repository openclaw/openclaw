import { describe, expect, it } from "vitest";
import { declaredPluginCapabilities, parsePluginCapabilities } from "./capabilities.js";
import {
  PLUGIN_CATEGORY_SLUGS,
  listMissingExternalCodePluginFieldPaths,
  normalizeExternalPluginCompatibility,
  validatePluginCategories,
  validateExternalCodePluginPackageJson,
} from "./index.js";

const gatewayVersion = "2026.3.24-beta.2";

describe("@openclaw/plugin-package-contract", () => {
  it("publishes the controlled plugin category taxonomy", () => {
    expect(PLUGIN_CATEGORY_SLUGS).toEqual(
      "channels models agent-runtimes memory context voice web computer-use media security integrations developer-tools infrastructure documents-files inbox-collaboration productivity scheduling finance-payments sales-marketing data-analytics agent-orchestration research other".split(
        " ",
      ),
    );
  });

  it("matches ClawHub web capability slugs for declared contracts and URLs", () => {
    expect(
      declaredPluginCapabilities({
        webSearchProviders: ["finder"],
        webFetchProviders: ["reader"],
        tools: [" "],
      }),
    ).toEqual(["web-fetch", "web-search"]);
    expect(parsePluginCapabilities("web-search,unknown, web-fetch,tools,web-search")).toEqual([
      "tools",
      "web-fetch",
      "web-search",
    ]);
  });

  it("validates ordered package-owned plugin categories", () => {
    expect(validatePluginCategories(undefined)).toEqual({ ok: true });
    expect(validatePluginCategories(["web", "tools", "runtime"])).toEqual({
      ok: true,
      categories: ["web", "tools", "runtime"],
    });
    expect(validatePluginCategories(["web", "web"])).toEqual({
      ok: false,
      error: "must not contain duplicates",
    });
  });

  it("normalizes the OpenClaw compatibility block for external plugins", () => {
    expect(
      normalizeExternalPluginCompatibility({
        version: "1.2.3",
        openclaw: {
          compat: { pluginApi: `>=${gatewayVersion}`, minGatewayVersion: gatewayVersion },
          build: { openclawVersion: gatewayVersion, pluginSdkVersion: "0.9.0" },
        },
      }),
    ).toEqual({
      pluginApiRange: ">=2026.3.24-beta.2",
      builtWithOpenClawVersion: gatewayVersion,
      pluginSdkVersion: "0.9.0",
      minGatewayVersion: gatewayVersion,
    });
  });

  it("falls back to install.minHostVersion and package version when compatible", () => {
    expect(
      normalizeExternalPluginCompatibility({
        version: "1.2.3",
        openclaw: {
          compat: { pluginApi: ">=1.0.0" },
          install: { minHostVersion: gatewayVersion },
        },
      }),
    ).toEqual({
      pluginApiRange: ">=1.0.0",
      builtWithOpenClawVersion: "1.2.3",
      minGatewayVersion: gatewayVersion,
    });
  });

  it("reports missing required fields with stable field paths", () => {
    const packageJson = { openclaw: { compat: {}, build: {} } };

    expect(listMissingExternalCodePluginFieldPaths(packageJson)).toEqual([
      "openclaw.compat.pluginApi",
      "openclaw.build.openclawVersion",
    ]);
    expect(validateExternalCodePluginPackageJson(packageJson).issues).toEqual([
      {
        fieldPath: "openclaw.compat.pluginApi",
        message: "openclaw.compat.pluginApi is required for external code plugin packages.",
      },
      {
        fieldPath: "openclaw.build.openclawVersion",
        message: "openclaw.build.openclawVersion is required for external code plugin packages.",
      },
    ]);
  });
});
