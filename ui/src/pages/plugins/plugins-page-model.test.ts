import { describe, expect, it } from "vitest";
import {
  inspectedClawHubRelease,
  presentedInstalledPlugin,
  pluginMutationBlockedReason,
} from "./plugins-page-model.ts";
import { createInspectResult, createPlugin } from "./plugins-page.test-support.ts";

it("only presents a differing inspected release for its own current installation", () => {
  const owner = createPlugin({
    origin: "global",
    version: "1.2.3",
    clawhubPackage: "@example/workboard",
  });
  const published = {
    packageName: "@example/workboard",
    version: "1.2.5",
    recommendedPrompts: ["Plan."],
  };
  const read = createInspectResult({
    plugin: { ...owner, version: "1.2.5", clawhubRelease: published },
    source: {
      kind: "clawhub",
      packageName: owner.clawhubPackage,
      integrity: "a".repeat(64),
      integrityKind: "sha256",
    },
    overview: { recommendedPrompts: ["Plan."] },
  });
  const release = inspectedClawHubRelease(owner, read);
  const cached = { ...owner, version: published.version, clawhubRelease: published };
  const local = {
    ...read,
    plugin: { ...read.plugin, clawhubRelease: undefined },
    overview: { recommendedPrompts: ["Local fallback"] },
  };
  expect(presentedInstalledPlugin(cached, inspectedClawHubRelease(cached, local))).toBe(cached);
  expect(presentedInstalledPlugin(owner, release)).toMatchObject({
    version: "1.2.5",
    recommendedPrompts: ["Plan."],
  });
  expect(presentedInstalledPlugin({ ...owner }, release)).toMatchObject({ version: "1.2.3" });
  for (const inspection of [
    { ...read, source: { kind: "git" as const } },
    { ...read, source: { ...read.source!, packageName: "@other/workboard" } },
    { ...read, source: { ...read.source!, integrity: undefined } },
    { ...read, plugin: { ...read.plugin, clawhubRelease: undefined } },
    {
      ...read,
      plugin: { ...read.plugin, clawhubRelease: { ...published, packageName: "@other/workboard" } },
    },
    { ...read, plugin: { ...read.plugin, clawhubRelease: { ...published, version: "1.2.3" } } },
    { ...read, plugin: { ...read.plugin, id: "sibling" } },
    { ...read, plugin: { ...read.plugin, installed: false } },
  ]) {
    expect(inspectedClawHubRelease(owner, inspection)).toBeUndefined();
  }
});

describe("plugin mutation access copy", () => {
  it("distinguishes a member restriction from a browser missing admin access", () => {
    const access = { connected: true, hasAdminAccess: false, mutationAllowed: true };
    expect(pluginMutationBlockedReason({ ...access, actorKind: "member" })).toBe(
      "You need admin access to change plugins.",
    );
    expect(pluginMutationBlockedReason({ ...access, actorKind: "browser" })).toBe(
      "This browser doesn’t have admin access. Reconnect with admin access to change plugins.",
    );
  });

  it("prioritizes reconnecting and preserves server mutation policy", () => {
    const access = {
      connected: false,
      hasAdminAccess: true,
      mutationAllowed: false,
      actorKind: "browser" as const,
    };
    expect(pluginMutationBlockedReason(access)).toBe("Reconnect to change plugins.");
    expect(pluginMutationBlockedReason({ ...access, connected: true })).toBe(
      "Plugin changes are disabled.",
    );
    expect(
      pluginMutationBlockedReason({ ...access, connected: true, mutationAllowed: true }),
    ).toBeNull();
  });
});
