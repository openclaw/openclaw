import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, expect, it, vi } from "vitest";
import {
  resolveAgentHarnessQueueInputAdapter,
  resolveCodexAgentHarnessNativeCompaction,
} from "../agents/harness/registry.js";
import { resolvePluginTrust } from "./installed-plugin-record-match.js";
import {
  createOwnershipHarness,
  createOwnershipRecord,
} from "./registry-ownership.test-support.js";
import { createTestPluginRegistry } from "./registry-runtime.test-helpers.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "codex-deployment-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const entry = path.join(root, "index.js");
writeFileSync(entry, "");
const candidate = {
  idHint: "codex",
  origin: "config" as const,
  packageName: "@openclaw/codex",
  packageVersion: "1.2.3",
  rootDir: root,
  packageDir: root,
  source: entry,
};
const params = {
  candidate,
  manifestId: "codex",
  env: {},
  registryPath: "registry",
  installRecords: {},
};
const approval = {
  pluginId: "codex",
  packageName: candidate.packageName,
  version: candidate.packageVersion,
  root,
  entry,
  closureSha256: new Uint8Array(32).fill(7),
};
const verifier = {
  readAuthenticatedApproval: () => approval,
  measureImmutableClosureSha256: () => new Uint8Array(32).fill(7),
};
const host = vi.hoisted(() => vi.fn<() => typeof verifier | undefined>());
vi.mock("./deployment-verifier.js", () => ({ getDeploymentVerifier: host }));

function register(overrides: Parameters<typeof createOwnershipRecord>[1], native = true) {
  const builder = createTestPluginRegistry();
  const record = createOwnershipRecord("codex", { ...candidate, ...overrides });
  builder.registry.plugins.push(record);
  const api = builder.createApi(record, { config: {} });
  api.registerAgentHarness(
    createOwnershipHarness("codex"),
    native
      ? {
          nativeCompaction: async () => ({ ok: true, compacted: true }),
        }
      : undefined,
  );
  api.registerCommand({
    name: "codex",
    description: "Codex",
    ownership: "reserved",
    exposeSenderIsOwner: true,
    handler: async () => ({ text: "ok" }),
  });
  return builder.registry;
}
function denied(overrides: Parameters<typeof createOwnershipRecord>[1], native = true) {
  const registry = register(overrides, native);
  expect(registry.agentHarnesses).toEqual([]);
  expect(registry.commands).toEqual([]);
}
it("admits only the measured Codex output without granting owner status or general official trust", async () => {
  host.mockReturnValueOnce(verifier);
  const trust = resolvePluginTrust(params);
  const registry = register({ trust });
  expect(registry.commands).toMatchObject([
    { pluginId: "codex", command: { name: "codex", ownership: "reserved" } },
  ]);
  expect(registry.commands[0]?.trustedOwnerStatusExposure).toBeUndefined();
  expect(trust.reason).not.toBe("trusted-official");
  const registration = expectDefined(registry.agentHarnesses[0], "deployed Codex harness");
  const compact = withPluginRuntimeRegistryScope(registry, () => {
    expect(resolveAgentHarnessQueueInputAdapter(registration.harness)).toBe(
      "legacy-question-category",
    );
    expect(() => resolveAgentHarnessQueueInputAdapter({ ...registration.harness })).toThrow(
      "changed during input adapter resolution",
    );
    return resolveCodexAgentHarnessNativeCompaction(registration.harness);
  });
  await expect(
    compact?.({
      sessionId: "test",
      sessionFile: entry,
      workspaceDir: root,
      nativeCompactionRequest: "required_preflight",
    }),
  ).resolves.toEqual({ ok: true, compacted: true });
  denied({ trust: { ...trust } });
  for (const mismatch of [
    { source: `${entry}.other` },
    { rootDir: path.dirname(root) },
    { packageVersion: "2" },
    { packageName: "@other/codex" },
  ]) {
    denied({ trust, ...mismatch });
  }
});
it("refuses config metadata, caller-supplied evidence, conflicting records and failed measurement", () => {
  denied({}, false);
  denied({
    trustedOfficialInstall: true,
    trust: { ...resolvePluginTrust(params), reason: "trusted-official" },
  });
  denied({ trust: resolvePluginTrust(params, verifier) });
  host.mockReturnValueOnce(verifier);
  denied({
    trust: resolvePluginTrust({
      ...params,
      installRecords: { codex: { source: "path", installPath: root } },
    }),
  });
  host.mockReset();
  host.mockReturnValueOnce({
    ...verifier,
    measureImmutableClosureSha256: () => new Uint8Array(32),
  });
  denied({ trust: resolvePluginTrust(params) });
});
it("does not transfer verified official plugin trust to Codex", () => {
  const pluginId = "firecrawl";
  const packageName = "@openclaw/firecrawl-plugin";
  const trust = resolvePluginTrust(
    { ...params, manifestId: pluginId, candidate: { ...candidate, idHint: pluginId, packageName } },
    { ...verifier, readAuthenticatedApproval: () => ({ ...approval, pluginId, packageName }) },
  );
  expect(trust.reason).toBe("trusted-official");
  denied({ trust, trustedOfficialInstall: true });
});
it.each(["global", "bundled"] as const)("preserves %s Codex rights", (origin) => {
  const registry = register({ origin });
  expect(registry.commands[0]?.trustedOwnerStatusExposure).toBe(true);
  expect(registry.agentHarnesses[0]?.nativeCompaction).toBeTypeOf("function");
});
