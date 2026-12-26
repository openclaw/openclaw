import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";

export type ToolSearchCatalogDescriptor = Readonly<Omit<ToolSearchCatalogEntry, "tool">>;

type PreparedCatalog = {
  descriptors: readonly ToolSearchCatalogDescriptor[];
  prompts: Map<string, string>;
  chars: number;
};

const preparedCatalogs = new Map<string, PreparedCatalog>();
const entryCatalogs = new WeakMap<readonly ToolSearchCatalogEntry[], PreparedCatalog>();
const MAX_CATALOGS = 32;
const MAX_CATALOG_CHARS = 1024 * 1024;
const MAX_PREPARED_CHARS = 4 * 1024 * 1024;
let preparedChars = 0;

export function prepareToolSearchCatalogDescriptors(entries: readonly ToolSearchCatalogEntry[]): {
  prepared: PreparedCatalog;
  reused: boolean;
} {
  const existing = entryCatalogs.get(entries);
  if (existing) {
    return { prepared: existing, reused: true };
  }
  let shareable = true;
  let schemaChars = 0;
  const encoded = entries.map(({ tool: _tool, parameters, outputSchema, ...descriptor }) => {
    const schemaJson = (schema: unknown) => {
      if (schema === undefined || descriptor.source === "client") {
        return undefined;
      }
      const published = getPublishedRuntimeToolInputSchema(schema);
      if (published) {
        schemaChars += published.json.length;
        return { fingerprint: published.fingerprint };
      }
      if (descriptor.source !== "openclaw") {
        shareable = false;
        return undefined;
      }
      const json = JSON.stringify(schema);
      schemaChars += json?.length ?? 0;
      return { fingerprint: sha256Hex(json), snapshotJson: json };
    };
    return {
      descriptor: [
        descriptor.id,
        descriptor.source,
        descriptor.sourceName,
        descriptor.name,
        descriptor.label,
        descriptor.description,
        descriptor.directVisible === true,
        descriptor.deferredByPin === true,
        descriptor.dispatchOnly === true,
        descriptor.requiresExactId === true,
        descriptor.mcp ? stableStringify(descriptor.mcp) : undefined,
      ] as const,
      listedMcpInput:
        descriptor.listedMcpInputSchema === null
          ? "unavailable"
          : schemaJson(descriptor.listedMcpInputSchema)?.fingerprint,
      parameters: schemaJson(parameters),
      outputSchema: schemaJson(outputSchema),
    };
  });
  const key = shareable
    ? JSON.stringify(
        encoded.map(({ descriptor, parameters, outputSchema, listedMcpInput }) => [
          descriptor,
          listedMcpInput,
          parameters?.fingerprint,
          outputSchema?.fingerprint,
        ]),
      )
    : undefined;
  const cached = key === undefined ? undefined : preparedCatalogs.get(key);
  if (cached && key !== undefined) {
    preparedCatalogs.delete(key);
    preparedCatalogs.set(key, cached);
    entryCatalogs.set(entries, cached);
    return { prepared: cached, reused: true };
  }
  const prepared: PreparedCatalog = {
    descriptors: entries.map(({ tool: _tool, ...descriptor }) =>
      descriptor.source === "client"
        ? { ...descriptor, parameters: undefined, outputSchema: undefined }
        : descriptor,
    ),
    prompts: new Map(),
    chars: (key?.length ?? 0) + schemaChars,
  };
  if (key !== undefined && key.length + schemaChars <= MAX_CATALOG_CHARS) {
    const snapshotSchema = <T>(schema: T, json: string | undefined): T => {
      if (json === undefined) {
        return schema;
      }
      // SAFETY: json encodes this native schema's JSON descriptor above.
      return freezeTrustedJsonSnapshot(JSON.parse(json) as T);
    };
    prepared.descriptors = Object.freeze(
      prepared.descriptors.map((descriptor, index) =>
        Object.freeze({
          ...descriptor,
          parameters: snapshotSchema(
            descriptor.parameters,
            encoded[index]!.parameters?.snapshotJson,
          ),
          outputSchema: snapshotSchema(
            descriptor.outputSchema,
            encoded[index]!.outputSchema?.snapshotJson,
          ),
          ...(descriptor.mcp
            ? // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON encoding must omit undefined; structuredClone preserves those members.
              { mcp: freezeTrustedJsonSnapshot(JSON.parse(JSON.stringify(descriptor.mcp))) }
            : {}),
        }),
      ),
    );
    preparedCatalogs.set(key, prepared);
    preparedChars += prepared.chars;
    while (preparedCatalogs.size > MAX_CATALOGS || preparedChars > MAX_PREPARED_CHARS) {
      const [oldestKey, oldest] = preparedCatalogs.entries().next().value!;
      preparedChars -= oldest.chars;
      preparedCatalogs.delete(oldestKey);
    }
  }
  entryCatalogs.set(entries, prepared);
  return { prepared, reused: false };
}

export function getToolSearchCatalogDescriptors(entries: readonly ToolSearchCatalogEntry[]) {
  return prepareToolSearchCatalogDescriptors(entries).prepared;
}
