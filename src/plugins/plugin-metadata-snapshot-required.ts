import { fileURLToPath } from "node:url";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { tryNativeRequireModule } from "./native-module-require.js";
import {
  snapshotReaderSlot,
  type CurrentSnapshotModule,
  type MetadataPolicyReaders,
  type SnapshotLoaderModule,
} from "./plugin-metadata-snapshot-readers.js";

function loadRequiredSnapshotReaders(): typeof import("./plugin-metadata-readers.runtime.js") {
  const modulePath = fileURLToPath(resolveRuntimeProcessEntrypointUrl("pluginMetadataReaders"));
  const native = tryNativeRequireModule(modulePath);
  if (!native.ok) {
    throw new Error(`Host plugin metadata runtime requires native loading: ${modulePath}`);
  }
  // SAFETY: Both fixed targets expose the typed metadata owner exports through the same entry.
  return native.moduleExport as typeof import("./plugin-metadata-readers.runtime.js");
}

export function getCurrentPluginMetadataSnapshotRequiredRuntime(
  params: Parameters<CurrentSnapshotModule["getCurrentPluginMetadataSnapshot"]>[0],
): ReturnType<CurrentSnapshotModule["getCurrentPluginMetadataSnapshot"]> {
  const reader =
    snapshotReaderSlot.getCurrentPluginMetadataSnapshot ??
    loadRequiredSnapshotReaders().getCurrentPluginMetadataSnapshot;
  return reader(params);
}

export function loadPluginMetadataSnapshotRuntime(
  params: Parameters<SnapshotLoaderModule["loadPluginMetadataSnapshot"]>[0],
): ReturnType<SnapshotLoaderModule["loadPluginMetadataSnapshot"]> {
  const reader =
    snapshotReaderSlot.loadPluginMetadataSnapshot ??
    loadRequiredSnapshotReaders().loadPluginMetadataSnapshot;
  return reader(params);
}

export function resolvePluginMetadataSnapshotRequiredRuntime(
  params: Parameters<SnapshotLoaderModule["resolvePluginMetadataSnapshot"]>[0],
): ReturnType<SnapshotLoaderModule["resolvePluginMetadataSnapshot"]> {
  const reader =
    snapshotReaderSlot.resolvePluginMetadataSnapshot ??
    loadRequiredSnapshotReaders().resolvePluginMetadataSnapshot;
  return reader(params);
}

export function listOpenClawPluginManifestMetadataRuntime(
  env?: Parameters<MetadataPolicyReaders["listOpenClawPluginManifestMetadata"]>[0],
): ReturnType<MetadataPolicyReaders["listOpenClawPluginManifestMetadata"]> {
  const reader =
    snapshotReaderSlot.listOpenClawPluginManifestMetadata ??
    loadRequiredSnapshotReaders().listOpenClawPluginManifestMetadata;
  return reader(env);
}

export function listKnownProviderAuthEnvVarNamesRuntime(
  params?: Parameters<MetadataPolicyReaders["listKnownProviderAuthEnvVarNamesCore"]>[0],
): ReturnType<MetadataPolicyReaders["listKnownProviderAuthEnvVarNamesCore"]> {
  const reader =
    snapshotReaderSlot.listKnownProviderAuthEnvVarNamesCore ??
    loadRequiredSnapshotReaders().listKnownProviderAuthEnvVarNamesCore;
  return reader(params);
}
