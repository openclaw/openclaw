import type {
  PluginSourceCustodyFork,
  PluginSourceCustodyTransfer,
} from "./plugin-generation-source-lookup.js";
import type { PluginSourceSnapshotFacts } from "./plugin-generation-source.types.js";
import type { PluginModuleCapture } from "./plugin-package-metadata-capture.js";

/** Captured source custody and module lookup operations owned by one generation. */
export type PluginGenerationArtifact = {
  sourceRoot: string;
  rootDir: string;
  boundaryRoot: string;
  sourceAliases: Record<string, string>;
  sourceDigest: string;
  executionAliases: ReadonlyMap<string, string>;
  executionSources: ReadonlyMap<string, string>;
  executionAlias: (filename: string) => string | undefined;
  sourceText: (filename: string) => string | undefined;
  sourceSnapshotFacts?: PluginSourceSnapshotFacts;
  frozenSource?: true;
  assertFrozenModule?: (filename: string) => void;
  sharedModule?: (importer: string, specifier: string) => string | undefined;
  linkHost: (hostRoot: string) => void;
  hasSource: (source: string) => boolean;
  resolve: (source: string, rejectHardlinks?: boolean) => string;
  captureRecoverySource: () => PluginSourceCustodyFork["source"];
  /** Nonblocking copy through the same capture owner; custody and forks stay synchronous. */
  captureRecoverySourceAsync?: () => Promise<PluginSourceCustodyFork["source"]>;
  retainSourceCustody: () => PluginSourceCustodyFork;
  takeSourceCustody: () => PluginSourceCustodyFork;
  describeSourceCustody?: () => PluginSourceCustodyTransfer;
  sourceForCaptured: (file: string) => string | undefined;
  moduleFacts: (importer: string) => Readonly<PluginModuleCapture> | undefined;
  moduleRoot: (filename: string) => string | undefined;
  assertModuleAvailable: (filename: string) => void;
  prepareModule: (filename: string) => string[];
  prepareDependency: (importer: string, specifier: string) => string[];
  prepareNativeScopes: (importer?: string) => { value: void; additions: string[] } | undefined;
  prepareNativeModule: (importer: string, specifier: string) => boolean;
  captureModule: (
    importer: string,
    specifier: string,
    conditions: readonly string[],
  ) => (({ target: URL } | { retryNative: true }) & { additions: string[] }) | undefined;
  captureResolvedModule: (filename: string) => string | undefined;
  dispose: () => void;
  disposeAsync: () => Promise<void>;
};
