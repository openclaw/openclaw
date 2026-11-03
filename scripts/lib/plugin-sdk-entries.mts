import deprecatedBarrelPluginSdkSubpathList from "./plugin-sdk-deprecated-barrel-subpaths.json" with { type: "json" };
import deprecatedPublicPluginSdkSubpathList from "./plugin-sdk-deprecated-public-subpaths.json" with { type: "json" };
import pluginSdkEntryList from "./plugin-sdk-entrypoints.json" with { type: "json" };
import privateLocalOnlyPluginSdkSubpathList from "./plugin-sdk-private-local-only-subpaths.json" with { type: "json" };

/**
 * All plugin SDK subpath entrypoints, including lazy runtime facades, come from the JSON registry.
 * @internal Shared repository-script contract.
 */
export const pluginSdkEntrypoints = [...pluginSdkEntryList];

/**
 * Plugin SDK subpath entrypoints.
 * @internal Shared test-configuration contract.
 */
export const pluginSdkSubpaths = pluginSdkEntrypoints;

const privateLocalOnlyPluginSdkSubpathSet = new Set(
  privateLocalOnlyPluginSdkSubpathList.filter(
    (entry) => typeof entry === "string" && !entry.includes("/"),
  ),
);

/**
 * Private plugin SDK entrypoints excluded from the typed, documented public API.
 * @internal Shared repository-script contract.
 */
export const privateLocalOnlyPluginSdkEntrypoints = pluginSdkSubpaths.filter((entry) =>
  privateLocalOnlyPluginSdkSubpathSet.has(entry),
);

export const publicPluginSdkEntrypoints = pluginSdkEntrypoints.filter(
  (entry) => !privateLocalOnlyPluginSdkSubpathSet.has(entry),
);

/**
 * Public plugin SDK subpaths.
 * @internal Shared repository-script contract.
 */
export const publicPluginSdkSubpaths = publicPluginSdkEntrypoints;

export const privateQaPluginSdkEntrypoints = [
  "qa-channel",
  "qa-channel-protocol",
  "qa-lab",
  "qa-runtime",
];

const nonProductionPluginSdkSubpathSet = new Set([
  "agent-runtime-test-contracts",
  "channel-contract-testing",
  "channel-ingress-test-runtime",
  "channel-test-helpers",
  "compiled-subprocess-testing",
  "plugin-test-api",
  "plugin-test-contracts",
  "plugin-state-test-runtime",
  "plugin-test-runtime",
  "provider-http-test-mocks",
  "provider-test-contracts",
  ...privateQaPluginSdkEntrypoints,
  "reply-payload-testing",
  "sqlite-runtime-testing",
  "test-env",
  "test-fixtures",
  "test-live",
  "test-live-auth",
  "test-media-generation",
  "test-media-understanding",
  "test-node-mocks",
  "test-state",
]);

export const productionPluginSdkEntrypoints = pluginSdkEntrypoints.filter(
  (entry) => !nonProductionPluginSdkSubpathSet.has(entry),
);

const productionPluginSdkEntrypointSet = new Set(productionPluginSdkEntrypoints);

export const packagedPrivatePluginSdkRuntimeEntrypoints =
  privateLocalOnlyPluginSdkEntrypoints.filter((entry) =>
    productionPluginSdkEntrypointSet.has(entry),
  );

/**
 * Deprecated public plugin SDK subpaths kept for compatibility.
 * @internal Shared repository-script contract.
 */
export const deprecatedPublicPluginSdkEntrypoints = publicPluginSdkSubpaths.filter((entry) =>
  deprecatedPublicPluginSdkSubpathList.includes(entry),
);

/**
 * Deprecated barrel entrypoints that should not be expanded further.
 * @internal Shared repository-script contract.
 */
const deprecatedBarrelPluginSdkSubpaths = new Set<string>(deprecatedBarrelPluginSdkSubpathList);
export const deprecatedBarrelPluginSdkEntrypoints = pluginSdkSubpaths.filter((entry) =>
  deprecatedBarrelPluginSdkSubpaths.has(entry),
);

export const supportedBundledFacadeSdkEntrypoints = [] as const;

export const publicPluginOwnedSdkEntrypoints = [
  "browser-extension-host",
  "memory-core-host-engine-foundation",
] as const;

/**
 * Build tsdown entry source paths for plugin SDK entrypoints.
 * @internal Shared repository-script contract.
 */
export function buildPluginSdkEntrySources(entries: readonly string[] = pluginSdkEntrypoints) {
  return Object.fromEntries(entries.map((entry) => [entry, `src/plugin-sdk/${entry}.ts`]));
}

/**
 * Build package export metadata for typed public SDK and official plugin runtime entrypoints.
 * @internal Shared repository-script contract.
 */
export function buildPluginSdkPackageExports() {
  return Object.fromEntries(
    pluginSdkEntrypoints.flatMap((entry) => {
      const publicEntry = publicPluginSdkEntrypoints.includes(entry);
      if (!publicEntry && !packagedPrivatePluginSdkRuntimeEntrypoints.includes(entry)) {
        return [];
      }
      return [
        [
          `./plugin-sdk/${entry}`,
          {
            ...(publicEntry ? { types: `./dist/plugin-sdk/${entry}.d.ts` } : {}),
            default: `./dist/plugin-sdk/${entry}.js`,
          },
        ],
      ];
    }),
  );
}

export function listUnpackagedPrivatePluginSdkDistArtifacts(
  entries: readonly string[] = pluginSdkEntrypoints,
  privateEntries: readonly string[] = privateLocalOnlyPluginSdkEntrypoints,
) {
  const privateSet = new Set(privateEntries);
  const privateEntrypoints = entries.filter((entry) => privateSet.has(entry));
  return [
    ...privateEntrypoints.map((entry) => `dist/plugin-sdk/${entry}.d.ts`),
    ...privateEntrypoints
      .filter((entry) => nonProductionPluginSdkSubpathSet.has(entry))
      .map((entry) => `dist/plugin-sdk/${entry}.js`),
  ];
}
