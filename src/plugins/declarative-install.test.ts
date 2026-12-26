import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { createPluginRuntimeCapabilityLease } from "./capability-lease.js";
import { resolvePluginTrust } from "./installed-plugin-record-match.js";
import { buildPluginManifestRecord } from "./manifest-record.js";
import { createPluginServiceDiagnostics } from "./service-diagnostics.js";
import { resolveManifestDeclaredWebProviderCandidatePluginIds } from "./web-provider-resolution-shared.js";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "declarative-plugin-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const entry = path.join(root, "index.js");
writeFileSync(entry, "");
const digest = new Uint8Array(32).fill(7);
const firecrawl = {
  pluginId: "firecrawl",
  packageName: "@openclaw/firecrawl-plugin",
  version: "1.2.3",
  root,
  entry,
  closureSha256: digest,
};
type Verifier = NonNullable<Parameters<typeof resolvePluginTrust>[1]>;
function fixture(approval: typeof firecrawl): Verifier {
  return {
    readAuthenticatedApproval: () => approval,
    measureImmutableClosureSha256: () => digest.slice(),
  };
}
function record(
  identity: typeof firecrawl,
  verifier?: Verifier,
  installRecords: Parameters<typeof resolvePluginTrust>[0]["installRecords"] = {},
) {
  const { pluginId: id, packageName, version } = identity;
  const candidate = {
    origin: "config" as const,
    idHint: id,
    packageName,
    packageVersion: version,
    rootDir: root,
    packageDir: root,
    source: entry,
  };
  const trust = resolvePluginTrust(
    { candidate, manifestId: id, registryPath: "registry", env: {}, installRecords },
    verifier,
  );
  expect(trust.origin).toBe("config");
  expect(trust.conversationAccessAccepted).toBeUndefined();
  return buildPluginManifestRecord({
    candidate,
    trust,
    manifest: {
      id,
      configSchema: {},
      contracts: id === "firecrawl" ? { webFetchProviders: [id] } : {},
    },
    manifestPath: path.join(root, "openclaw.plugin.json"),
    diagnostics: [],
    rejectHardlinks: true,
  });
}
function webCandidates(verifier?: Verifier) {
  const plugin = record(firecrawl, verifier);
  return resolveManifestDeclaredWebProviderCandidatePluginIds({
    contract: "webFetchProviders",
    configKey: "webFetch",
    sandboxed: true,
    manifestRecords: [plugin],
  });
}
it("requires independent immutable output verification for the existing fetch gate", () => {
  expect(record(firecrawl).trust?.reason).toBe("record-missing");
  expect(webCandidates()).toEqual([]);
  expect(webCandidates(fixture(firecrawl))).toEqual(["firecrawl"]);
  for (const mismatch of [
    { pluginId: "other" },
    { packageName: "@other/plugin" },
    { version: "1.2.4" },
    { root: path.dirname(root) },
    { entry: path.join(root, "other.js") },
    { closureSha256: new Uint8Array(32) },
  ]) {
    expect(webCandidates(fixture({ ...firecrawl, ...mismatch }))).toEqual([]);
  }
  expect(
    webCandidates({ ...fixture(firecrawl), readAuthenticatedApproval: () => undefined }),
  ).toEqual([]);
  expect(
    webCandidates({
      ...fixture(firecrawl),
      measureImmutableClosureSha256: () => {
        throw new Error("unavailable");
      },
    }),
  ).toEqual([]);
  const other = { ...firecrawl, packageName: "@other/plugin" };
  expect(record(other, fixture(other)).trustedOfficialInstall).toBeUndefined();
});
it("does not override a conflicting install record", () => {
  const plugin = record(firecrawl, fixture(firecrawl), {
    firecrawl: { source: "path", installPath: root },
  });
  expect(plugin.trust?.reason).toBe("record-missing");
  expect(plugin.trustedOfficialInstall).toBeUndefined();
});
it("preserves the diagnostics exporter identity check", () => {
  const exporter = {
    ...firecrawl,
    pluginId: "diagnostics-prometheus",
    packageName: "@openclaw/diagnostics-prometheus",
  };
  const lease = createPluginRuntimeCapabilityLease("fixture");
  function diagnostics(plugin: ReturnType<typeof record>) {
    const { id, origin, source, trustedOfficialInstall } = plugin;
    return createPluginServiceDiagnostics(
      {
        id,
        pluginId: id,
        origin,
        source,
        trustedOfficialInstall,
        service: { id, start: () => {} },
      },
      lease,
    );
  }
  expect(diagnostics(record(exporter))).toBeUndefined();
  expect(diagnostics(record(exporter, fixture(exporter)))).toBeDefined();
  expect(diagnostics(record(firecrawl, fixture(firecrawl)))).toBeUndefined();
  lease.revoke();
});
