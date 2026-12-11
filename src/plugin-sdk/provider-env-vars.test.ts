import { getProviderEnvVars as getImageProviderEnvVars } from "openclaw/plugin-sdk/image-generation-core";
import { listKnownProviderAuthEnvVarNames as listAuthEnvVarNames } from "openclaw/plugin-sdk/provider-auth";
import { resolveProviderAuthEnvVarCandidates } from "openclaw/plugin-sdk/provider-env-vars";
import { describe, expect, it } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";

type LookupParams = NonNullable<Parameters<typeof listAuthEnvVarNames>[0]>;
const readers = [
  {
    name: "image-generation-core/getProviderEnvVars",
    read: (params: LookupParams) => getImageProviderEnvVars("compat-provider", params),
    expected: ["COMPAT_PROVIDER_KEY"],
  },
  {
    name: "provider-env-vars/resolveProviderAuthEnvVarCandidates",
    read: (params: LookupParams) =>
      resolveProviderAuthEnvVarCandidates(params)["compat-provider"] ?? [],
    expected: ["COMPAT_PROVIDER_KEY"],
  },
  {
    name: "provider-auth/listKnownProviderAuthEnvVarNames",
    read: listAuthEnvVarNames,
    expected: ["COMPAT_PROVIDER_KEY", "COMPAT_USAGE_KEY"],
  },
];

const compatProviderFixture = {
  plugins: [
    {
      id: "compat-provider",
      origin: "workspace",
      setup: { providers: [{ id: "compat-provider", envVars: ["COMPAT_PROVIDER_KEY"] }] },
      providerUsageAuthEnvVars: { "compat-provider": ["COMPAT_USAGE_KEY"] },
    },
  ],
} satisfies Parameters<typeof createPluginMetadataSnapshotFixture>[0];

function fixtureLookupParams(
  version: string,
  fixture: Parameters<typeof createPluginMetadataSnapshotFixture>[0],
): LookupParams {
  const snapshot = createPluginMetadataSnapshotFixture(fixture);
  const { providerAuthContributions: _contributions, ...releasedOwners } = snapshot.owners;
  const metadataSnapshot =
    version === "current" ? snapshot : { ...snapshot, owners: Object.freeze(releasedOwners) };
  return { metadataSnapshot };
}

describe.each(["current", "v2026.9.4"])("provider environment SDK with %s snapshots", (version) => {
  it.each(readers)(
    "preserves manifest names and trust filtering through $name",
    ({ read, expected }) => {
      const params = fixtureLookupParams(version, compatProviderFixture);

      expect(read(params)).toEqual(expect.arrayContaining(expected));
      const untrustedNames = read({
        ...params,
        config: {},
        includeUntrustedWorkspacePlugins: false,
      });
      expect(untrustedNames).not.toContain("COMPAT_PROVIDER_KEY");
      expect(untrustedNames).not.toContain("COMPAT_USAGE_KEY");
    },
  );

  it("keeps the inherited object methods for standard provider IDs", () => {
    const result = resolveProviderAuthEnvVarCandidates(
      fixtureLookupParams(version, compatProviderFixture),
    );

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    const hasOwnProperty = result.hasOwnProperty.bind(result);
    expect(hasOwnProperty("compat-provider")).toBe(true);
    expect(hasOwnProperty("missing")).toBe(false);
    expect(result.toString.bind(result)()).toBe("[object Object]");
  });

  it("keeps declared prototype keys as own enumerable data on a plain object", () => {
    const providers = [
      { id: "__proto__", envVars: ["COMPAT_PROTO_VAR"] },
      { id: "constructor", envVars: ["COMPAT_CONSTRUCTOR_VAR"] },
      { id: "toString", envVars: ["COMPAT_TO_STRING_VAR"] },
      { id: "prototype", envVars: ["COMPAT_PROTOTYPE_VAR"] },
    ];
    const result = resolveProviderAuthEnvVarCandidates(
      fixtureLookupParams(version, {
        plugins: [{ id: "compat-prototype-provider", origin: "global", setup: { providers } }],
      }),
    );
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    for (const { id, envVars } of providers) {
      expect(Object.prototype.propertyIsEnumerable.call(result, id)).toBe(true);
      expect(result[id]).toEqual(envVars);
    }
  });
});
