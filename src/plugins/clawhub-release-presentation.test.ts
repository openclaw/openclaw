import { describe, expect, it, vi } from "vitest";
import {
  parsePluginInstallRecordMap,
  serializePluginInstallRecordMap,
} from "../config/plugin-install-record-map.js";
import * as client from "../infra/clawhub-client.js";
import { buildClawHubPluginInstallRecordFields } from "./clawhub-install-records.js";
import {
  parseClawHubReleasePresentation,
  readInstalledClawHubPresentation,
  recoverInstalledClawHubRelease,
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

it("follows version cursors past newer native releases and validates the historical bundle digest", async () => {
  const digest = "a".repeat(64);
  const lookup = {
    baseUrl: registry,
    packageName,
    version: "1.2.3",
    pinned: false,
    installedAt: "2026-01-02T00:00:00Z",
    integrity: digest,
  };
  const read = vi.spyOn(client, "fetchClawHubJson").mockImplementation(async ({ path, search }) => {
    if (path?.endsWith("/versions")) {
      if (search?.cursor === "older") {
        return {
          items: [
            { version: "1.2.5", createdAt: 1 },
            { version: "1.2.3", createdAt: 0 },
          ],
          nextCursor: null,
        };
      }
      return {
        items: Array.from({ length: 10 }, (_, i) => ({
          version: `2.0.${i}`,
          createdAt: Date.parse("2026-02-01"),
        })),
        nextCursor: "older",
      };
    }
    if (!path?.includes("/versions/")) {
      return { package: { ...pkg, stats: { versions: 12 } } };
    }
    const v = path?.split("/").at(-1);
    return {
      package: pkg,
      version: {
        version: v,
        sha256hash: v === "1.2.5" ? digest : "b".repeat(64),
        pluginManifestSummary: summary,
      },
    };
  });
  try {
    expect(await recoverInstalledClawHubRelease(lookup)).toMatchObject({
      version: "1.2.5",
      displayName: "Release title",
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/v1/packages/%40partner%2Fmaps/versions",
        search: expect.objectContaining({ cursor: "older" }),
        skipAuth: true,
      }),
    );
    expect(read).toHaveBeenCalledTimes(5);
  } finally {
    read.mockRestore();
  }
});

it("ignores a later publication of identical bytes before accepting historical presentation", async () => {
  const sha256hash = "a".repeat(64);
  const lookup = {
    baseUrl: registry,
    packageName,
    version: "1.2.3",
    installedAt: "2026-01-02T00:00:00Z",
    integrity: sha256hash,
    pinned: false,
  };
  const read = vi.spyOn(client, "fetchClawHubJson").mockImplementation(async ({ path }) => {
    if (path?.endsWith("/versions")) {
      return {
        items: [{ version: "1.2.3" }, { version: "2.0.0" }, { version: "1.2.5" }],
        nextCursor: null,
      };
    }
    if (!path?.includes("/versions/")) {
      return { package: { ...pkg, stats: { versions: 3 } } };
    }
    const candidateVersion = path?.split("/").at(-1);
    const createdAt = Date.parse(candidateVersion === "1.2.5" ? "2026-01-01" : "2026-01-03");
    return {
      package: pkg,
      version: {
        version: candidateVersion,
        createdAt,
        sha256hash,
        pluginManifestSummary: {
          presentation: { displayName: `Release ${candidateVersion}` },
          recommendedPrompts: [`Only ${candidateVersion}`],
        },
      },
      versions: { items: [{ version: "1.2.5", createdAt: Date.parse("2026-01-01") }] },
    };
  });
  try {
    expect(await recoverInstalledClawHubRelease(lookup)).toMatchObject({
      version: "1.2.5",
      displayName: "Release 1.2.5",
      recommendedPrompts: ["Only 1.2.5"],
    });
    expect(await recoverInstalledClawHubRelease({ ...lookup, pinned: true })).toBeUndefined();
  } finally {
    read.mockRestore();
  }
});

it.each(["ambiguous", "pinned", "oversized-readme"])(
  "requires one proven release without a README preview: %s",
  async (scenario) => {
    const digest = "a".repeat(64);
    const basePath = "/api/v1/packages/%40partner%2Fmaps";
    const lookup = {
      baseUrl: registry,
      packageName,
      version: scenario === "pinned" ? "1.2.5" : "1.2.3",
      pinned: scenario === "pinned",
      installedAt: "2026-01-05T00:00:00Z",
      integrity: digest,
    };
    const read = vi
      .spyOn(client, "fetchClawHubJson")
      .mockImplementation(async ({ path, search }) => {
        if (path === `${basePath}/detail` && scenario !== "ambiguous") {
          throw new Error("413 README too large");
        }
        const items = [
          { version: "1.2.5", createdAt: 3 },
          { version: "1.2.3", createdAt: 1 },
        ];
        if (path === `${basePath}/versions`) {
          return { items, nextCursor: null };
        }
        if (path === basePath) {
          return { package: { ...pkg, stats: { versions: items.length } } };
        }
        const selected = search?.version ?? path?.split("/").at(-1);
        return {
          package: pkg,
          version: {
            version: selected,
            createdAt: 2,
            sha256hash:
              scenario === "oversized-readme" && selected === "1.2.3" ? "b".repeat(64) : digest,
            pluginManifestSummary: { presentation: { displayName: `Name ${selected}` } },
          },
          versions: { items },
        };
      });
    try {
      const result = await recoverInstalledClawHubRelease(lookup);
      if (scenario === "ambiguous") {
        expect(result).toBeUndefined();
      } else {
        expect(result).toMatchObject({ packageName, version: "1.2.5", displayName: "Name 1.2.5" });
      }
      expect(
        read.mock.calls.every(([params]) => params.skipAuth && !params.path?.endsWith("/detail")),
      ).toBe(true);
    } finally {
      read.mockRestore();
    }
  },
);

it.each([2, undefined])(
  "rejects incomplete or unaccounted public history (package total: %s)",
  async (total) => {
    const digest = "a".repeat(64);
    const read = vi.spyOn(client, "fetchClawHubJson").mockImplementation(async ({ path }) => {
      if (path?.endsWith("/versions")) {
        return { items: [{ version: "1.2.3", createdAt: 1 }], nextCursor: null };
      }
      if (path?.endsWith("/versions/1.2.3")) {
        return {
          package: pkg,
          version: { version: "1.2.3", sha256hash: digest, pluginManifestSummary: summary },
        };
      }
      return { package: { ...pkg, stats: { versions: total } } };
    });
    try {
      expect(
        await recoverInstalledClawHubRelease({
          baseUrl: registry,
          packageName,
          version: "1.2.3",
          integrity: digest,
          pinned: false,
        }),
      ).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  },
);

it.each(["1.2.3", "1.2.5"])(
  "keeps local presentation when eligible ZIP %s has no digest",
  async (unknown) => {
    const digest = "a".repeat(64);
    const read = vi.spyOn(client, "fetchClawHubJson").mockImplementation(async ({ path }) => {
      if (path?.endsWith("/versions")) {
        return { items: [{ version: "1.2.3" }, { version: "1.2.5" }], nextCursor: null };
      }
      if (!path?.includes("/versions/")) {
        return { package: { ...pkg, stats: { versions: 2 } } };
      }
      const candidateVersion = path.split("/").at(-1);
      return {
        package: pkg,
        version: {
          version: candidateVersion,
          pluginManifestSummary: summary,
          ...(candidateVersion === unknown
            ? { files: [{ path: "plugin.json" }] }
            : { sha256hash: digest }),
        },
      };
    });
    try {
      expect(
        await recoverInstalledClawHubRelease({
          baseUrl: registry,
          packageName,
          version: "1.2.3",
          integrity: digest,
          pinned: false,
        }),
      ).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  },
);

it.each(["legacy-zip", "npm-pack"])(
  "checks only eligible npm-pack candidates alongside a digestless %s",
  async (kind) => {
    const digest = "a".repeat(64);
    const read = vi.spyOn(client, "fetchClawHubJson").mockImplementation(async ({ path }) => {
      if (path?.endsWith("/versions")) {
        return { items: [{ version: "1.2.5" }, { version: "1.2.3" }], nextCursor: null };
      }
      if (!path?.includes("/versions/")) {
        return { package: { ...pkg, stats: { versions: 2 } } };
      }
      const selected = path.split("/").at(-1);
      return {
        package: pkg,
        version: {
          version: selected,
          artifact: selected === "1.2.5" ? { kind: "npm-pack", sha256: digest } : { kind },
          pluginManifestSummary: summary,
        },
      };
    });
    try {
      const result = await recoverInstalledClawHubRelease({
        baseUrl: registry,
        packageName,
        integrity: digest,
        pinned: false,
        artifactKind: "npm-pack",
      });
      if (kind === "legacy-zip") {
        expect(result).toMatchObject({ version: "1.2.5", displayName: "Release title" });
      } else {
        expect(result).toBeUndefined();
      }
    } finally {
      read.mockRestore();
    }
  },
);
