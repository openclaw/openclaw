import type { Mock } from "vitest";
import type { installPluginFromClawHub } from "./clawhub.js";
import { clawHubVersionMetadata } from "./clawhub.test-fixtures.js";
import {
  DEMO_ARCHIVE_SHA256,
  DEMO_CLAWPACK_INTEGRITY,
  DEMO_CLAWPACK_SHA256,
} from "./clawhub.test-support.js";

export const npmArtifact = { kind: "npm-pack", format: "tgz", sha256: DEMO_CLAWPACK_SHA256 };
export const npmProvenance = { npmIntegrity: "sha512-clawpack", npmShasum: "1".repeat(40) };
export const npmDownload = {
  archivePath: "/tmp/clawhub-demo/demo-2026.3.22.tgz",
  integrity: DEMO_CLAWPACK_INTEGRITY,
  sha256Hex: DEMO_CLAWPACK_SHA256,
  artifact: "clawpack",
  clawpackHeaderSha256: DEMO_CLAWPACK_SHA256,
  ...npmProvenance,
};
export const incompatibleApi = { pluginApiRange: ">=2026.12.15" };

type Scenario = {
  name: string;
  options?: Partial<Parameters<typeof installPluginFromClawHub>[0]>;
  requested?: string;
  host?: string;
  family?: string;
  latest?: { pluginApiRange: string; minGatewayVersion?: string };
  unreadable?: string;
  withoutClawPack?: string;
  downloadError?: string;
  installs?: string;
  scans?: number;
};
export const compatibleUpdateCases: Scenario[] = [
  { name: "installs the newest compatible stable release", installs: "2026.12.13" },
  {
    name: "skips a compatible release without a ClawPack",
    withoutClawPack: "2026.12.13",
    installs: "2026.12.12",
  },
  {
    name: "reads partial versions in the latest range like the compatibility check",
    host: "2026.11.30",
    options: { acceptCodePluginUpdate: (version) => version >= "2026.11.28" },
    latest: { pluginApiRange: ">2026.12 <=2026.12.31" },
    installs: "2026.11.30",
  },
  { name: "stops when a candidate cannot be read", unreadable: "2026.12.14" },
  { name: "stops when the candidate cannot be downloaded", downloadError: "Not Found" },
  {
    name: "needs a valid gateway version on latest",
    latest: { ...incompatibleApi, minGatewayVersion: "not-semver" },
    scans: 0,
  },
  {
    name: "needs a valid plugin API range on latest",
    latest: { pluginApiRange: ">=2026.12.15 || >=2027.1.1" },
    scans: 0,
  },
  { name: "needs a known host version", host: "unknown", scans: 0 },
  {
    name: "respects an integrity pin",
    options: { expectedIntegrity: DEMO_CLAWPACK_INTEGRITY },
    scans: 0,
  },
  { name: "keeps an explicit version strict", requested: "2026.12.15", scans: 0 },
  { name: "excludes bundles", family: "bundle-plugin", scans: 0 },
  {
    name: "excludes installs",
    options: { mode: "install", acceptCodePluginUpdate: undefined },
    scans: 0,
  },
  {
    name: "excludes forced replacements",
    options: { mode: "update", acceptCodePluginUpdate: undefined },
    scans: 0,
  },
];
export function prepareCompatibleUpdate(
  scenario: Scenario,
  fixtures: {
    mocks: Record<
      "parseSpec" | "latestVersion" | "hostVersion" | "listVersions" | "fetchVersion" | "download",
      Mock
    >;
    mockPackage: (data: Record<string, unknown>) => void;
    mockDownload: (data: Record<string, unknown>) => void;
    requestError: (status: number, body: string, path: string) => Error;
  },
) {
  const { mocks, mockPackage, mockDownload, requestError } = fixtures;
  const { requested, host = "2026.12.13", latest = incompatibleApi } = scenario;
  mocks.parseSpec.mockReturnValueOnce({ name: "demo", version: requested });
  mocks.latestVersion.mockReturnValue("2026.12.15");
  mockPackage({ family: scenario.family ?? "code-plugin", compatibility: latest });
  mocks.hostVersion.mockReturnValue(host);
  mocks.listVersions.mockImplementation(async ({ cursor }: { cursor?: string }) => ({
    items: (cursor
      ? ["2026.12.13", "2026.12.12", "2026.11.30"]
      : ["2026.12.15", "2026.12.18-beta.1", "2026.12.14"]
    ).map((version) => ({ version })),
    nextCursor: cursor ? null : "page-2",
  }));
  mocks.fetchVersion.mockImplementation(async ({ version }: { version: string }) => {
    if (version === scenario.unreadable) {
      throw new Error("503 Service Unavailable");
    }
    return clawHubVersionMetadata({
      version,
      ...(version === scenario.withoutClawPack
        ? { sha256hash: DEMO_ARCHIVE_SHA256 }
        : { artifact: npmArtifact }),
      compatibility:
        version === "2026.12.15"
          ? latest
          : { pluginApiRange: `>=${version}`, minGatewayVersion: "2026.6.8" },
    });
  });
  if (scenario.downloadError) {
    mocks.download.mockRejectedValueOnce(
      requestError(
        404,
        scenario.downloadError,
        "/api/v1/packages/demo/versions/2026.12.13/artifact/download",
      ),
    );
  } else {
    mockDownload(npmDownload);
  }
}
