import { isDeepStrictEqual } from "node:util";
import type {
  SkillLibrarySelection,
  SkillsLibraryActivateParams,
} from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { SKILL_LIBRARY_MAX_SELECTIONS } from "../../../packages/gateway-protocol/src/skill-library-limits.js";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import type { OpenClawStateDatabaseOptions } from "../../state/openclaw-state-db.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "../../state/openclaw-state-worker-context.js";
import { SkillLibraryError } from "../skill-library-error.js";
import type { SkillEntry } from "../types.js";
import {
  materializeSkillLibrarySelection,
  readPreparedSkillLibrarySelection,
} from "./filesystem.kernel.js";
import { skillLibraryRevisionDir } from "./paths.js";
import type { SkillLibraryReadQueries, SkillLibrarySelectionRead } from "./read.contract.js";
import {
  readSkillLibrarySelectionDescriptions,
  readSkillLibrarySelectionManifests,
} from "./selection-read.js";
import { selectSkillLibraryRevisionMetadataBatch } from "./selection-read.kernel.js";
import { captureSkillLibraryAccess } from "./store-access.js";
import { getSkillLibraryCatalogRevision } from "./store-authority.js";
import { readSkillLibraryStore, type SkillLibraryAuthority } from "./store.js";
type PreparedSelection = {
  pins: SkillLibrarySelection[];
  revisions: SkillLibrarySelectionRead["revisions"];
  assertCurrent: () => void;
  isCatalogCurrent: () => boolean;
  coordinationKey: string;
};
const preparedSelections = new WeakMap<readonly SkillLibrarySelection[], PreparedSelection>();

export function assertPreparedSkillLibrarySelection(
  selections?: readonly SkillLibrarySelection[],
): void {
  const prepared = selections && preparedSelections.get(selections);
  if (prepared) {
    prepared.assertCurrent();
    if (!isDeepStrictEqual(prepared.pins, selections)) {
      throw new SkillLibraryError("CONFLICT", "Prepared skill selection changed. Retry.");
    }
  }
}

function bindPreparedSelection(
  prepared: {
    value: SkillLibrarySelectionRead;
    assertCurrent: () => void;
    isCatalogCurrent: () => boolean;
  },
  coordinationKey: string,
) {
  const { selections, revisions } = prepared.value;
  preparedSelections.set(selections, {
    pins: captureSkillLibrarySelection(selections),
    revisions,
    assertCurrent: prepared.assertCurrent,
    isCatalogCurrent: prepared.isCatalogCurrent,
    coordinationKey,
  });
  return selections;
}

function currentPreparedSelection(
  selections: readonly SkillLibrarySelection[],
  coordinationKey: string,
) {
  const prepared = preparedSelections.get(selections);
  if (
    prepared?.coordinationKey === coordinationKey &&
    prepared.isCatalogCurrent() &&
    isDeepStrictEqual(prepared.pins, selections)
  ) {
    prepared.assertCurrent();
    return prepared;
  }
  return undefined;
}

function prepareSelectionRevisionRead(
  selections: readonly SkillLibrarySelection[],
  prepared: PreparedSelection | undefined,
) {
  const known = prepared?.revisions;
  const missing = selections.filter((_, index) => !known?.[index]);
  return {
    missing,
    assertCurrent: () => prepared?.assertCurrent(),
    complete(read: SkillLibrarySelectionRead["revisions"] | undefined) {
      prepared?.assertCurrent();
      if (missing.length && !read) {
        return undefined;
      }
      let index = 0;
      return selections.map((_, pin) => known?.[pin] ?? read?.[index++]);
    },
  };
}

const selectedEntryCache = new Map<string, { catalogRevision: object; entries: SkillEntry[] }>();

function captureSkillLibrarySelection(selections: readonly SkillLibrarySelection[]) {
  return selections.map(({ skillId, revision, name, ownerProfileId }) => ({
    skillId,
    revision,
    name,
    ownerProfileId,
  }));
}

export function captureSkillLibraryPreparation(
  selections: readonly SkillLibrarySelection[],
  assertCallerCurrent?: () => void,
) {
  const libraryContext = selections.length ? captureOpenClawStateWorkerContext() : undefined;
  const librarySelections = captureSkillLibrarySelection(selections);
  const prepared =
    libraryContext &&
    currentPreparedSelection(selections, libraryContext.admission.coordinationKey);
  if (prepared) {
    preparedSelections.set(librarySelections, prepared);
  }
  return {
    librarySelections,
    libraryContext,
    assertCurrent: () => {
      assertCallerCurrent?.();
      assertPreparedSkillLibrarySelection(librarySelections);
      libraryContext?.maintenanceScope?.assertAdmission();
      libraryContext?.admission.assertCurrent();
    },
  };
}

export async function readSelectedSkillLibraryFiles(
  selection: SkillLibrarySelection,
  options: OpenClawStateDatabaseOptions = {},
) {
  const directory = skillLibraryRevisionDir(selection.skillId, selection.revision, options.env);
  const metadata = (await readSkillLibrarySelectionManifests([selection], options))?.[0];
  if (!metadata) {
    throw new SkillLibraryError("NOT_FOUND", "Selected skill revision is unavailable.");
  }
  const { readSkillLibraryManifestTree } = await import("./bundle.js");
  return await readSkillLibraryManifestTree(directory, metadata.files_json, selection.revision);
}

export async function seedSkillLibrarySelection(
  authority: SkillLibraryAuthority,
  options: OpenClawStateDatabaseOptions = {},
): Promise<SkillLibrarySelection[]> {
  if (!authority.profileId) {
    return [];
  }
  const access = captureSkillLibraryAccess(authority, options);
  const prepared = await access.read("seed", undefined);
  return bindPreparedSelection(prepared, access.admission.coordinationKey);
}

export type PreparedSkillLibrarySession = Pick<
  SkillLibraryReadQueries["session"]["output"],
  "selections" | "presentation"
> & {
  assertCurrent: () => void;
};

export async function prepareSkillLibrarySession(
  authority: SkillLibraryAuthority,
  options: OpenClawStateDatabaseOptions = {},
): Promise<PreparedSkillLibrarySession> {
  const access = captureSkillLibraryAccess(authority, options);
  const prepared = await access.read("session", undefined);
  return {
    selections: bindPreparedSelection(prepared, access.admission.coordinationKey),
    presentation: prepared.value.presentation,
    assertCurrent: prepared.assertCurrent,
  };
}

export async function changeSkillLibrarySelection(
  authority: SkillLibraryAuthority,
  current: readonly SkillLibrarySelection[],
  params: SkillsLibraryActivateParams,
  options: OpenClawStateDatabaseOptions = {},
): Promise<SkillLibrarySelection[]> {
  if (params.action !== "refresh" && !params.skillId) {
    throw new SkillLibraryError("INVALID_BUNDLE", "attach/detach requires skillId.");
  }
  if (params.action === "detach") {
    authority.assertCurrent();
    return current.filter((item) => item.skillId !== params.skillId);
  }
  const access = captureSkillLibraryAccess(authority, options);
  const prepared = await access.read("change", {
    current: captureSkillLibrarySelection(current),
    params: { ...params },
  });
  return bindPreparedSelection(prepared, access.admission.coordinationKey);
}

export function loadSkillLibrarySelection(
  selections: readonly SkillLibrarySelection[],
  options: OpenClawStateDatabaseOptions = {},
): SkillEntry[] {
  if (!selections.length) {
    return [];
  }
  const context = captureOpenClawStateReadWorkerContext({
    path: options.database?.path ?? options.path,
    env: options.env,
  });
  const catalogRevision = getSkillLibraryCatalogRevision(context.admission);
  const prepared = currentPreparedSelection(selections, context.admission.coordinationKey);
  const cacheKey = JSON.stringify([
    resolveStateDir(options.env),
    context.admission.databasePath,
    selections,
  ]);
  const cached = selectedEntryCache.get(cacheKey);
  if (cached?.catalogRevision === catalogRevision) {
    return [...cached.entries];
  }
  if (selections.length > SKILL_LIBRARY_MAX_SELECTIONS) {
    throw new SkillLibraryError("LIMIT", "Invalid session skill selection.");
  }
  const metadata = prepareSelectionRevisionRead(selections, prepared);
  const revisions = metadata.complete(
    metadata.missing.length
      ? readSkillLibraryStore(
          (db) => selectSkillLibraryRevisionMetadataBatch(db, metadata.missing),
          options,
        )
      : [],
  );
  const entries = revisions && materializeSkillLibrarySelection(selections, revisions, options.env);
  return cacheSkillLibrarySelection(cacheKey, catalogRevision, entries);
}

export async function prepareSkillLibrarySelection(
  inputSelections: readonly SkillLibrarySelection[],
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env">,
  assertCurrent: () => void,
): Promise<SkillEntry[]> {
  assertCurrent();
  if (!inputSelections.length) {
    return [];
  }
  const capturedOptions = {
    ...options,
    env: cloneEnvWithPlatformSemantics(options.env ?? process.env),
  };
  const context = captureOpenClawStateReadWorkerContext(capturedOptions);
  const prepared = currentPreparedSelection(inputSelections, context.admission.coordinationKey);
  const selections = captureSkillLibrarySelection(inputSelections);
  const catalogRevision = getSkillLibraryCatalogRevision(context.admission);
  const cacheKey = JSON.stringify([
    resolveStateDir(capturedOptions.env),
    context.admission.databasePath,
    selections,
  ]);
  const cached = selectedEntryCache.get(cacheKey);
  if (cached?.catalogRevision === catalogRevision) {
    return [...cached.entries];
  }
  if (selections.length > SKILL_LIBRARY_MAX_SELECTIONS) {
    throw new SkillLibraryError("LIMIT", "Invalid session skill selection.");
  }
  const metadata = prepareSelectionRevisionRead(selections, prepared);
  const revisions = metadata.complete(
    metadata.missing.length
      ? await readSkillLibrarySelectionDescriptions(metadata.missing, capturedOptions)
      : [],
  );
  assertCurrent();
  if (prepared && revisions) {
    const entries = await readPreparedSkillLibrarySelection(
      selections,
      revisions,
      capturedOptions.env,
      assertCurrent,
    );
    assertCurrent();
    metadata.assertCurrent();
    return cacheSkillLibrarySelection(cacheKey, catalogRevision, entries);
  }
  const { runSkillLibraryFilesystemTask } = await import("../runtime/refresh.js");
  const result =
    revisions &&
    (await runSkillLibraryFilesystemTask({
      kind: "selection",
      selections,
      revisions,
      stateDir: resolveStateDir(capturedOptions.env),
    }));
  assertCurrent();
  metadata.assertCurrent();
  if (result && result.kind !== "selection") {
    throw new Error("Unexpected skill library selection response");
  }
  return cacheSkillLibrarySelection(cacheKey, catalogRevision, result?.entries);
}

function cacheSkillLibrarySelection(
  cacheKey: string,
  catalogRevision: object,
  entries: SkillEntry[] | undefined,
) {
  if (!entries) {
    throw new SkillLibraryError(
      "NOT_FOUND",
      "Pinned skill library is unavailable; restore it before running this session.",
    );
  }
  selectedEntryCache.set(cacheKey, { catalogRevision, entries });
  if (selectedEntryCache.size > 32) {
    selectedEntryCache.delete(selectedEntryCache.keys().next().value!);
  }
  return [...entries];
}
