import { describe, expect, it } from "vitest";
import {
  parsePluginInstallRecordMap,
  serializePluginInstallRecordMap,
} from "../config/plugin-install-record-map.js";
import { buildClawHubPluginInstallRecordFields } from "./clawhub-install-records.js";
import {
  parseClawHubReleasePresentation,
  readInstalledClawHubPresentation,
} from "./clawhub-release-presentation.js";

const packageName = "@partner/maps";
const version = "1.0.0";
const registry = "https://hub.example.org";
const icon = "/api/v1/skill-icons/" + "1".repeat(64);
const pkg = {
  name: packageName,
  family: "bundle-plugin",
  displayName: "Wrong latest title",
  latestVersion: "2.0.0",
};
const summary = {
  presentation: {
    displayName: "Release title",
    shortDescription: "Release summary",
    longDescription: "Release detail",
  },
  recommendedPrompts: [" Build  a map "],
  providers: ["not display data"],
  icon,
};
const parse = (response: unknown) =>
  parseClawHubReleasePresentation({ response, packageName, version, baseUrl: registry });

describe("exact-release bundle presentation", () => {
  it("round-trips only display fields through the install record without network", () => {
    const release = parse({ package: pkg, version: { version, pluginManifestSummary: summary } });
    const fields = buildClawHubPluginInstallRecordFields({
      source: "clawhub",
      clawhubUrl: registry,
      clawhubPackage: packageName,
      clawhubFamily: "bundle-plugin",
      version,
      clawhubReleasePresentation: release,
    });
    const installs = parsePluginInstallRecordMap(
      JSON.parse(serializePluginInstallRecordMap({ maps: fields })),
    );
    const result = readInstalledClawHubPresentation({
      record: { origin: "global", format: "bundle", packageVersion: version },
      installRecord: installs?.maps,
    });
    expect(result).toEqual({
      packageName,
      version,
      ...summary.presentation,
      recommendedPrompts: ["Build a map"],
      iconUrl: registry + icon,
    });
  });
  it("discards malformed optional data in a saved receipt without invalidating the installation", () => {
    const records = parsePluginInstallRecordMap({
      maps: {
        source: "clawhub",
        version,
        clawhubPackage: packageName,
        clawhubReleasePresentation: {
          packageName,
          version,
          iconUrl: "file:///tmp/icon.png",
          recommendedPrompts: [" ", 12],
          displayName: "Still valid",
        },
      },
    });
    const cached = records?.maps?.clawhubReleasePresentation;
    expect(cached?.displayName).toBe("Still valid");
    expect(cached?.iconUrl).toBeUndefined();
    expect(cached?.recommendedPrompts).toBeUndefined();
  });
  it.each([
    { package: { ...pkg, name: "other" }, version: { version, pluginManifestSummary: summary } },
    { package: pkg, version: { version: "2.0.0", pluginManifestSummary: summary } },
    {
      package: { ...pkg, family: "code-plugin" },
      version: { version, pluginManifestSummary: summary },
    },
    { package: pkg, version: { version } },
    null,
  ])("never borrows from latest, unrelated, or native identity", (response) =>
    expect(parse(response)).toBeUndefined(),
  );
  it("drops bad fields independently and prefers the version icon to the summary icon", () => {
    expect(
      parse({
        package: pkg,
        version: {
          version,
          icon,
          pluginManifestSummary: {
            icon: "https://example.org/other.png",
            presentation: {
              displayName: {},
              longDescription: "  Detail  ",
              shortDescription: "x".repeat(30_000),
            },
            recommendedPrompts: [" "],
          },
        },
      }),
    ).toEqual({ packageName, version, iconUrl: registry + icon, longDescription: "Detail" });
    expect(
      parse({
        package: pkg,
        version: {
          version,
          icon: "javascript:bad",
          pluginManifestSummary: { icon: "./local.png" },
        },
      }),
    ).toBeUndefined();
  });
  it("keeps the verified release when only the unrelated root package has a version", () => {
    const release = parse({ package: pkg, version: { version, pluginManifestSummary: summary } });
    expect(
      readInstalledClawHubPresentation({
        record: { origin: "global", format: "bundle", packageVersion: "0.9.0" },
        manifest: { format: "bundle" },
        installRecord: {
          source: "clawhub",
          clawhubFamily: "bundle-plugin",
          clawhubPackage: packageName,
          version,
          clawhubReleasePresentation: release,
        },
      }),
    ).toEqual(release);
  });
  it("uses the installed bundle manifest rather than the root npm package version", () => {
    const release = parse({ package: pkg, version: { version, pluginManifestSummary: summary } });
    const installRecord = {
      source: "clawhub" as const,
      version,
      clawhubPackage: packageName,
      clawhubBundleManifestVersion: "1.2.3",
      clawhubReleasePresentation: release,
    };
    const record = {
      origin: "global" as const,
      format: "bundle" as const,
      packageVersion: "0.9.0",
    };
    expect(
      readInstalledClawHubPresentation({
        record,
        installRecord,
        manifest: { format: "bundle", version: "1.2.3" },
      }),
    ).toEqual(release);
    expect(
      readInstalledClawHubPresentation({
        record,
        installRecord,
        manifest: { format: "bundle", version: "0.9.0" },
      }),
    ).toBeUndefined();
  });
  it.each([
    "stale-record",
    "stale-cache",
    "stale-manifest",
    "wrong-package",
    "git",
    "path",
    "native",
  ])("keeps local presentation for %s", (scenario) => {
    const release = parse({ package: pkg, version: { version, pluginManifestSummary: summary } });
    const result = readInstalledClawHubPresentation({
      record: {
        origin: "global",
        format: scenario === "native" ? "openclaw" : "bundle",
        packageVersion: scenario === "stale-record" ? "2.0.0" : version,
      },
      manifest: { version: scenario === "stale-manifest" ? "0.9.0" : version },
      installRecord: {
        source: scenario === "git" || scenario === "path" ? scenario : "clawhub",
        clawhubFamily: "bundle-plugin",
        clawhubPackage: scenario === "wrong-package" ? "other" : packageName,
        version: scenario === "stale-cache" ? "2.0.0" : version,
        clawhubReleasePresentation: release,
      },
    });
    expect(result).toBeUndefined();
  });
});
