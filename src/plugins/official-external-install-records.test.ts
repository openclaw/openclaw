import { describe, expect, it } from "vitest";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import {
  isCommunityClawHubInstallRecord as isCommunity,
  isOfficialCatalogLookupPluginIdReplacement as isReplacement,
  isThirdPartyNpmInstallRecord as isThirdParty,
  isTrustedOfficialCatalogLookupDuplicate as isDuplicate,
  isTrustedOfficialPluginInstallRecord as isTrusted,
  resolveTrustedSourceLinkedOfficialClawHubInstall as resolveClawHub,
  resolveTrustedSourceLinkedOfficialNpmInstall as resolveNpm,
} from "./official-external-install-records.js";

const QQBOT_EXPECTED_INTEGRITY =
  "sha512-5+86FN7ddFIGgKSxJj5M9nqmvupUDQm3FgAU0atDLFpWEh8f/BWL3/BiSpXLxpfxYp40dtiyTiM+lQm9dANFJw==";

function npmInstall(
  packageName: string,
  version: string,
  overrides: Partial<PluginInstallRecord> = {},
): PluginInstallRecord {
  return {
    source: "npm",
    spec: `${packageName}@${version}`,
    resolvedName: packageName,
    resolvedSpec: `${packageName}@${version}`,
    ...overrides,
  };
}

function clawhubInstall(
  packageName: string,
  overrides: Partial<PluginInstallRecord> = {},
): PluginInstallRecord {
  return {
    source: "clawhub",
    spec: `clawhub:${packageName}`,
    clawhubPackage: packageName,
    clawhubUrl: "https://clawhub.ai",
    clawhubChannel: "official",
    ...overrides,
  };
}

describe("community ClawHub install identity", () => {
  const community = (overrides: Partial<PluginInstallRecord> = {}) =>
    clawhubInstall("@vendor/demo", { clawhubChannel: "community", ...overrides });

  it("accepts a consistent community listing without granting official trust", () => {
    expect(isCommunity("demo", "@vendor/demo", community())).toBe(true);
    expect(isTrusted({ pluginId: "demo", packageName: "@vendor/demo", record: community() })).toBe(
      false,
    );
  });

  it.each([
    { clawhubChannel: "official" },
    { clawhubChannel: undefined },
    { clawhubUrl: undefined },
    { clawhubUrl: "https://example.invalid" },
    { clawhubPackage: "@vendor/other" },
    { resolvedName: "@vendor/other" },
    { spec: "clawhub:@vendor/other" },
    { spec: undefined, clawhubPackage: undefined },
    { source: "npm" },
  ] satisfies Partial<PluginInstallRecord>[])(
    "rejects inconsistent community evidence %j",
    (override) => {
      expect(isCommunity("demo", "@vendor/demo", community(override))).toBe(false);
    },
  );

  it("rejects official catalog identities recorded as community", () => {
    expect(
      isCommunity(
        "acpx",
        "@openclaw/acpx",
        clawhubInstall("@openclaw/acpx", { clawhubChannel: "community" }),
      ),
    ).toBe(false);
    expect(isCommunity("acpx", "@vendor/demo", community())).toBe(false);
    expect(isCommunity("demo", undefined, community())).toBe(false);
  });
});

describe("official plugin install trust", () => {
  const packageName = "@openclaw/fish-audio-speech";
  const npmRecord = npmInstall(packageName, "2026.7.2");
  const trusts = (record: PluginInstallRecord) =>
    isTrusted({ pluginId: "fish-audio-speech", packageName, record });

  it("binds the declared legacy id to the actual official package", () => {
    expect(isTrusted({ pluginId: "fish-audio", packageName, record: npmRecord })).toBe(true);
  });

  it.each([
    { pluginId: "fish-audio-speech", packageName: undefined },
    { pluginId: "unrelated-plugin", packageName },
    { pluginId: "fish-audio-speech", packageName: "@vendor/fish-audio-speech" },
  ])("rejects an unbound catalog identity $pluginId / $packageName", (identity) => {
    expect(isTrusted({ ...identity, record: npmRecord })).toBe(false);
  });

  it.each([
    { spec: "@vendor/fish-audio-speech" },
    { resolvedName: "@vendor/fish-audio-speech" },
    { resolvedSpec: "@vendor/fish-audio-speech@1.0.0" },
    { clawhubPackage: "@vendor/fish-audio-speech" },
    { spec: "file:/tmp/official.tgz" },
    { resolvedName: `${packageName}@2026.7.2` },
    { spec: undefined, resolvedName: undefined, resolvedSpec: undefined },
    { artifactKind: "npm-pack" },
    { sourcePath: "/tmp/official" },
    { source: "path" },
  ] satisfies Partial<PluginInstallRecord>[])(
    "rejects invalid official and third-party npm provenance %j",
    (override) => {
      expect(trusts({ ...npmRecord, ...override })).toBe(false);
      expect(
        isThirdParty("demo", "@vendor/demo", npmInstall("@vendor/demo", "1.0.0", override)),
      ).toBe(false);
    },
  );

  it.each<[Partial<PluginInstallRecord>, boolean]>([
    [{}, true],
    [{ clawhubUrl: undefined }, false],
    [{ clawhubUrl: "https://example.invalid" }, false],
    [{ clawhubChannel: "community" }, false],
    [{ resolvedName: "@vendor/acpx" }, false],
    [{ spec: undefined, clawhubPackage: undefined }, false],
  ])("requires current ClawHub authority %j: %s", (overrides, trusted) => {
    expect(
      isTrusted({
        pluginId: "acpx",
        packageName: "@openclaw/acpx",
        record: clawhubInstall("@openclaw/acpx", { resolvedName: "@openclaw/acpx", ...overrides }),
      }),
    ).toBe(trusted);
  });
});

describe("trusted official npm install records", () => {
  it("preserves canonical official updates for resolved-spec-only evidence", () => {
    const record: PluginInstallRecord = { source: "npm", resolvedSpec: "@openclaw/acpx@2026.7.2" };
    expect(resolveNpm({ pluginId: "acpx", record })?.npmSpec).toBe("@openclaw/acpx");
    record.resolvedSpec = "@synthetic/unrelated@1.0.0";
    expect(resolveNpm({ pluginId: "acpx", record })).toBeUndefined();
  });

  it("returns a replacement only for a catalog-declared legacy id", () => {
    const record = npmInstall("@openclaw/fish-audio-speech", "2026.7.2-beta.7");

    expect(resolveNpm({ pluginId: "fish-audio", record })).toEqual({
      npmSpec: "@openclaw/fish-audio-speech",
      pluginId: "fish-audio-speech",
      replacementPluginId: "fish-audio-speech",
    });
    expect(resolveNpm({ pluginId: "unrelated-plugin", record })).toBeUndefined();
  });

  it("rewrites a catalog-declared legacy npm package to the current official spec", () => {
    const record = npmInstall("@openclaw/qqbot", "1.9.0");
    const expected = {
      expectedIntegrity: QQBOT_EXPECTED_INTEGRITY,
      npmSpec: "@tencent-connect/openclaw-qqbot@2.0.5",
      pluginId: "openclaw-qqbot",
      replaceNpmPackage: true,
      replacedNpmVersions: ["2.0.1", "2.0.2", "2.0.3", "2.0.4"],
    };

    expect(resolveNpm({ pluginId: "openclaw-qqbot", record })).toEqual(expected);
    expect(resolveNpm({ pluginId: "qqbot", record })).toEqual({
      ...expected,
      replacementPluginId: "openclaw-qqbot",
    });
    const replacement = (expectedPluginId: string, expectedReplacementPluginId: string) =>
      isReplacement({ expectedPluginId, expectedReplacementPluginId });
    expect(replacement("qqbot", "openclaw-qqbot")).toBe(true);
    expect(replacement("fish-audio", "fish-audio-speech")).toBe(false);
  });

  it.each([
    ["openclaw-qqbot", { resolvedName: "@vendor/qqbot" }],
    ["qqbot", { sourcePath: "/tmp/openclaw-qqbot" }],
  ] as const)("rejects %s migration with invalid provenance %j", (pluginId, override) => {
    expect(
      resolveNpm({
        pluginId,
        record: npmInstall("@openclaw/qqbot", "1.9.0", override),
      }),
    ).toBeUndefined();
  });

  it.each<[string, Partial<PluginInstallRecord>, boolean]>([
    ["@tencent-connect/openclaw-qqbot", {}, true],
    ["@vendor/openclaw-qqbot", { resolvedName: "@tencent-connect/openclaw-qqbot" }, false],
    ["@tencent-connect/openclaw-qqbot", { artifactKind: "npm-pack" }, false],
  ])(
    "drops a catalog duplicate only for unanimous npm identity %s %j",
    (name, override, expected) => {
      expect(
        isDuplicate({
          pluginId: "qqbot",
          replacementPluginId: "openclaw-qqbot",
          replacementRecord: npmInstall(name, "2.0.1", override),
        }),
      ).toBe(expected);
    },
  );

  it("never accepts the legacy Fish Audio id through ClawHub", () => {
    const record = clawhubInstall("@openclaw/fish-audio-speech");
    expect(resolveClawHub({ pluginId: "fish-audio", record })).toBeUndefined();
  });
});
