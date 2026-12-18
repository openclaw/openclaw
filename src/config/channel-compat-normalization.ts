import { asNullableRecord as asObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLegacyDmAliases,
  type CompatMutationResult,
} from "../channels/plugins/dm-access.js";
import {
  normalizeChannelAccounts,
  type NormalizeLegacyChannelAccountParams,
} from "./channel-config-normalization.js";
import { mergeMissing } from "./merge-missing.js";

export { normalizeLegacyDmAliases };
export { asObjectRecord };
export type { CompatMutationResult };
export type {
  NormalizeChannelConfigEntryParams,
  NormalizeLegacyChannelAccountParams,
} from "./channel-config-normalization.js";

export type LegacyStreamingAliasOptions = {
  resolvedMode: string;
  aliasOnlyMode?: string;
  includePreviewChunk?: boolean;
  resolvedNativeTransport?: unknown;
};

export type RetiredChannelKeyRemoval = {
  key: string;
  pathPrefix: string;
};

function parseAliasStreamingMode(value: unknown): "off" | "partial" | "block" | "progress" | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "off" ||
    normalized === "partial" ||
    normalized === "block" ||
    normalized === "progress"
    ? normalized
    : null;
}

export function resolveLegacyAliasStreamingMode(
  entry: Record<string, unknown>,
  defaultMode: "off" | "partial" | "block" | "progress",
): "off" | "partial" | "block" | "progress" {
  const nestedMode = asObjectRecord(entry.streaming)?.mode;
  const parsed =
    parseAliasStreamingMode(nestedMode ?? entry.streaming) ??
    parseAliasStreamingMode(entry.streamMode);
  if (parsed) {
    return parsed;
  }
  if (typeof entry.streaming === "boolean") {
    return entry.streaming ? "partial" : "off";
  }
  return defaultMode;
}

export function hasLegacyAccountStreamingAliases(
  value: unknown,
  match: (entry: unknown) => boolean,
): boolean {
  return Object.values(asObjectRecord(value) ?? {}).some((account) => match(account));
}

export function normalizeLegacyStreamingAliases(
  params: {
    entry: Record<string, unknown>;
    pathPrefix: string;
    changes: string[];
  } & LegacyStreamingAliasOptions,
): CompatMutationResult {
  const beforeStreaming = params.entry.streaming;
  const hadLegacyStreamMode = params.entry.streamMode !== undefined;
  const hasLegacyFlatFields =
    params.entry.chunkMode !== undefined ||
    params.entry.blockStreaming !== undefined ||
    params.entry.blockStreamingCoalesce !== undefined ||
    (params.includePreviewChunk === true && params.entry.draftChunk !== undefined) ||
    params.entry.nativeStreaming !== undefined;
  const shouldNormalize =
    hadLegacyStreamMode ||
    typeof beforeStreaming === "boolean" ||
    typeof beforeStreaming === "string" ||
    hasLegacyFlatFields;
  if (!shouldNormalize) {
    return { entry: params.entry, changed: false };
  }

  const updated = { ...params.entry };
  let changed = false;
  const streaming = { ...asObjectRecord(updated.streaming) };
  const block = { ...asObjectRecord(streaming.block) };
  const preview = { ...asObjectRecord(streaming.preview) };

  let movedStreamMode = false;
  if (
    (hadLegacyStreamMode ||
      typeof beforeStreaming === "boolean" ||
      typeof beforeStreaming === "string") &&
    streaming.mode === undefined
  ) {
    streaming.mode = params.resolvedMode;
    movedStreamMode = hadLegacyStreamMode;
    const source = hadLegacyStreamMode
      ? "streamMode"
      : `streaming (${typeof beforeStreaming === "boolean" ? "boolean" : "scalar"})`;
    params.changes.push(
      `Moved ${params.pathPrefix}.${source} → ${params.pathPrefix}.streaming.mode (${params.resolvedMode}).`,
    );
    changed = true;
  }
  if (hadLegacyStreamMode) {
    if (!movedStreamMode) {
      params.changes.push(
        `Removed ${params.pathPrefix}.streamMode (${params.pathPrefix}.streaming.mode already set).`,
      );
    }
    delete updated.streamMode;
    changed = true;
  }
  const moveOrRemoveAlias = (
    flatKey: string,
    target: Record<string, unknown>,
    slot: string,
    nestedPath: string,
    value = updated[flatKey],
  ) => {
    if (updated[flatKey] === undefined) {
      return;
    }
    const nested = `${params.pathPrefix}.streaming.${nestedPath}`;
    if (target[slot] === undefined) {
      target[slot] = value;
      params.changes.push(`Moved ${params.pathPrefix}.${flatKey} → ${nested}.`);
    } else {
      params.changes.push(`Removed ${params.pathPrefix}.${flatKey} (${nested} already set).`);
    }
    delete updated[flatKey];
    changed = true;
  };
  moveOrRemoveAlias("chunkMode", streaming, "chunkMode", "chunkMode");
  moveOrRemoveAlias("blockStreaming", block, "enabled", "block.enabled");
  if (params.includePreviewChunk === true) {
    moveOrRemoveAlias("draftChunk", preview, "chunk", "preview.chunk");
  }
  moveOrRemoveAlias("blockStreamingCoalesce", block, "coalesce", "block.coalesce");
  if (updated.nativeStreaming !== undefined && params.resolvedNativeTransport !== undefined) {
    moveOrRemoveAlias(
      "nativeStreaming",
      streaming,
      "nativeTransport",
      "nativeTransport",
      params.resolvedNativeTransport,
    );
  } else if (
    typeof beforeStreaming === "boolean" &&
    streaming.nativeTransport === undefined &&
    params.resolvedNativeTransport !== undefined
  ) {
    streaming.nativeTransport = params.resolvedNativeTransport;
    params.changes.push(
      `Moved ${params.pathPrefix}.streaming (boolean) → ${params.pathPrefix}.streaming.nativeTransport.`,
    );
    changed = true;
  }

  if (
    changed &&
    beforeStreaming === undefined &&
    streaming.mode === undefined &&
    params.aliasOnlyMode !== undefined
  ) {
    streaming.mode = params.aliasOnlyMode;
    params.changes.push(
      `Set ${params.pathPrefix}.streaming.mode (${params.aliasOnlyMode}) to keep the previous default while migrating flat streaming keys.`,
    );
  }

  if (Object.keys(preview).length > 0) {
    streaming.preview = preview;
  }
  if (Object.keys(block).length > 0) {
    streaming.block = block;
  }
  updated.streaming = streaming;
  return { entry: updated, changed };
}

function buildRootFlatDeliverySeed(
  entry: Record<string, unknown>,
  includePreviewChunk: boolean | undefined,
): Record<string, unknown> | null {
  const seed: Record<string, unknown> = {};
  if (entry.chunkMode !== undefined) {
    seed.chunkMode = entry.chunkMode;
  }
  const block: Record<string, unknown> = {};
  if (entry.blockStreaming !== undefined) {
    block.enabled = entry.blockStreaming;
  }
  if (entry.blockStreamingCoalesce !== undefined) {
    block.coalesce = entry.blockStreamingCoalesce;
  }
  if (Object.keys(block).length > 0) {
    seed.block = block;
  }
  if (includePreviewChunk === true && entry.draftChunk !== undefined) {
    seed.preview = { chunk: entry.draftChunk };
  }
  return Object.keys(seed).length > 0 ? seed : null;
}

function seedMaterializedAccountStreaming(params: {
  created: Record<string, unknown>;
  rootNestedBefore: Record<string, unknown> | null;
  rootFlat: Record<string, unknown> | null;
  rootAfter: Record<string, unknown>;
}): Record<string, unknown> {
  const { created } = params;
  const rootNested = params.rootNestedBefore ?? {};
  const rootFlat = params.rootFlat ?? {};
  const seeded = structuredClone(rootNested);
  for (const source of [created, rootFlat, params.rootAfter]) {
    mergeMissing(seeded, structuredClone(source));
  }
  if (created.chunkMode !== undefined) {
    seeded.chunkMode = created.chunkMode;
  }
  const createdCoalesce = asObjectRecord(asObjectRecord(created.block)?.coalesce);
  if (createdCoalesce) {
    const rootCoalesce =
      asObjectRecord(asObjectRecord(rootNested.block)?.coalesce) ??
      asObjectRecord(asObjectRecord(rootFlat.block)?.coalesce);
    seeded.block = {
      ...asObjectRecord(seeded.block),
      coalesce: { ...structuredClone(rootCoalesce ?? {}), ...structuredClone(createdCoalesce) },
    };
  }
  const rootNestedPreviewChunk = asObjectRecord(rootNested.preview)?.chunk;
  if (
    rootNestedPreviewChunk !== undefined &&
    asObjectRecord(created.preview)?.chunk !== undefined
  ) {
    seeded.preview = {
      ...asObjectRecord(seeded.preview),
      chunk: structuredClone(rootNestedPreviewChunk),
    };
  }
  return seeded;
}

export function normalizeLegacyChannelAliases(params: {
  entry: Record<string, unknown>;
  pathPrefix: string;
  changes: string[];
  normalizeDm?: boolean;
  rootDmPromoteAllowFrom?: boolean;
  normalizeAccountDm?: boolean;
  seedAccountStreamingFromRoot?: boolean;
  resolveStreamingOptions: (entry: Record<string, unknown>) => LegacyStreamingAliasOptions;
  normalizeAccountExtra?: (params: NormalizeLegacyChannelAccountParams) => CompatMutationResult;
}): CompatMutationResult {
  let updated = params.entry;
  let changed = false;

  const rootFlatDeliverySeed =
    params.seedAccountStreamingFromRoot === true
      ? buildRootFlatDeliverySeed(
          params.entry,
          params.resolveStreamingOptions(params.entry).includePreviewChunk,
        )
      : null;
  const rootNestedStreamingBefore =
    params.seedAccountStreamingFromRoot === true ? asObjectRecord(params.entry.streaming) : null;

  if (params.normalizeDm === true) {
    const dm = normalizeLegacyDmAliases({
      entry: updated,
      pathPrefix: params.pathPrefix,
      changes: params.changes,
      promoteAllowFrom: params.rootDmPromoteAllowFrom,
    });
    updated = dm.entry;
    changed = dm.changed;
  }

  const streaming = normalizeLegacyStreamingAliases({
    entry: updated,
    pathPrefix: params.pathPrefix,
    changes: params.changes,
    ...params.resolveStreamingOptions(updated),
  });
  updated = streaming.entry;
  changed = changed || streaming.changed;

  const rootStreaming = asObjectRecord(updated.streaming);

  const accounts = normalizeChannelAccounts({
    entry: updated,
    pathPrefix: params.pathPrefix,
    changes: params.changes,
    normalizeAccount: ({ account, accountId, pathPrefix: accountPathPrefix }) => {
      const displayPath = `${params.pathPrefix}.accounts.*`;
      let accountEntry = account;
      let accountChanged = false;

      if (params.normalizeAccountDm === true) {
        const accountDm = normalizeLegacyDmAliases({
          entry: accountEntry,
          pathPrefix: displayPath,
          changes: params.changes,
        });
        accountEntry = accountDm.entry;
        accountChanged = accountDm.changed;
      }

      const accountStreamingOptions = { ...params.resolveStreamingOptions(accountEntry) };
      if (rootStreaming) {
        delete accountStreamingOptions.aliasOnlyMode;
      }
      const beforeAccountStreaming = accountEntry.streaming;
      const accountStreaming = normalizeLegacyStreamingAliases({
        entry: accountEntry,
        pathPrefix: displayPath,
        changes: params.changes,
        ...accountStreamingOptions,
      });
      accountEntry = accountStreaming.entry;
      accountChanged = accountChanged || accountStreaming.changed;

      if (
        params.seedAccountStreamingFromRoot === true &&
        accountStreaming.changed &&
        beforeAccountStreaming === undefined &&
        rootStreaming
      ) {
        const created = asObjectRecord(accountEntry.streaming);
        if (created) {
          const seeded = seedMaterializedAccountStreaming({
            created,
            rootNestedBefore: rootNestedStreamingBefore,
            rootFlat: rootFlatDeliverySeed,
            rootAfter: rootStreaming,
          });
          if (JSON.stringify(seeded) !== JSON.stringify(created)) {
            accountEntry = { ...accountEntry, streaming: seeded };
            params.changes.push(
              `Copied ${params.pathPrefix}.streaming into ${displayPath}.streaming to keep inherited settings while migrating flat streaming keys.`,
            );
          }
        }
      } else if (rootFlatDeliverySeed && beforeAccountStreaming !== undefined) {
        const accountStreamingObject = asObjectRecord(accountEntry.streaming);
        if (accountStreamingObject) {
          let seededAccount = accountStreamingObject;
          const setNestedSlot = (section: "block" | "preview", key: string, value: unknown) => {
            seededAccount = {
              ...seededAccount,
              [section]: { ...asObjectRecord(seededAccount[section]), [key]: value },
            };
          };
          if (
            rootFlatDeliverySeed.chunkMode !== undefined &&
            seededAccount.chunkMode === undefined
          ) {
            seededAccount = { ...seededAccount, chunkMode: rootFlatDeliverySeed.chunkMode };
          }
          const rootFlatBlock = asObjectRecord(rootFlatDeliverySeed.block);
          const rootFlatBlockEnabled = rootFlatBlock?.enabled;
          if (
            rootFlatBlockEnabled !== undefined &&
            asObjectRecord(seededAccount.block)?.enabled === undefined
          ) {
            setNestedSlot("block", "enabled", rootFlatBlockEnabled);
          }
          const rootFlatCoalesce = asObjectRecord(rootFlatBlock?.coalesce);
          if (rootFlatCoalesce) {
            const accountCoalesce = asObjectRecord(asObjectRecord(seededAccount.block)?.coalesce);
            const mergedCoalesce = {
              ...structuredClone(rootFlatCoalesce),
              ...structuredClone(accountCoalesce ?? {}),
            };
            if (JSON.stringify(mergedCoalesce) !== JSON.stringify(accountCoalesce ?? {})) {
              setNestedSlot("block", "coalesce", mergedCoalesce);
            }
          }
          const rootFlatPreviewChunk = asObjectRecord(rootFlatDeliverySeed.preview)?.chunk;
          if (
            rootFlatPreviewChunk !== undefined &&
            asObjectRecord(seededAccount.preview)?.chunk === undefined
          ) {
            setNestedSlot("preview", "chunk", structuredClone(rootFlatPreviewChunk));
          }
          if (seededAccount !== accountStreamingObject) {
            accountEntry = { ...accountEntry, streaming: seededAccount };
            accountChanged = true;
            params.changes.push(
              `Copied flat ${params.pathPrefix} delivery keys into ${displayPath}.streaming to keep inherited settings while migrating flat streaming keys.`,
            );
          }
        }
      }

      const accountExtra = params.normalizeAccountExtra?.({
        account: accountEntry,
        accountId,
        pathPrefix: accountPathPrefix,
        changes: params.changes,
      });
      if (accountExtra) {
        accountEntry = accountExtra.entry;
        accountChanged = accountChanged || accountExtra.changed;
      }

      return { entry: accountEntry, changed: accountChanged };
    },
  });
  return { entry: accounts.entry, changed: changed || accounts.changed };
}

export function hasLegacyStreamingAliases(
  value: unknown,
  options?: { includePreviewChunk?: boolean; includeNativeTransport?: boolean },
): boolean {
  const entry = asObjectRecord(value);
  if (!entry) {
    return false;
  }
  return (
    entry.streamMode !== undefined ||
    typeof entry.streaming === "boolean" ||
    typeof entry.streaming === "string" ||
    entry.chunkMode !== undefined ||
    entry.blockStreaming !== undefined ||
    entry.blockStreamingCoalesce !== undefined ||
    (options?.includePreviewChunk === true && entry.draftChunk !== undefined) ||
    (options?.includeNativeTransport === true && entry.nativeStreaming !== undefined)
  );
}
