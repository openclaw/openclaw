import { isDeepStrictEqual } from "node:util";
import {
  SKILL_LIBRARY_MAX_SELECTIONS,
  type SkillLibrarySelection,
  type SkillsLibraryActivateParams,
} from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import type { OpenClawStateDatabaseOptions } from "../../state/openclaw-state-db.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "../../state/openclaw-state-worker-context.js";
import { runSkillLibraryFilesystemTask } from "../runtime/refresh.js";
import { SkillLibraryError } from "../skill-library-error.js";
import type { SkillEntry } from "../types.js";
import { readSkillLibraryManifestTree } from "./bundle.js";
import { materializeSkillLibrarySelection } from "./filesystem.kernel.js";
import { skillLibraryRevisionDir } from "./paths.js";
import type { SkillLibraryReadQueries } from "./read.contract.js";
import {
  readSkillLibrarySelectionDescriptions,
  readSkillLibrarySelectionManifests,
} from "./selection-read.js";
import { selectSkillLibraryRevisionMetadataBatch } from "./selection-read.kernel.js";
import { captureSkillLibraryAccess } from "./store-access.js";
import { getSkillLibraryCatalogRevision } from "./store-authority.js";
import { readSkillLibraryStore, type SkillLibraryAuthority } from "./store.js";
const preparedSelections = new WeakMap<readonly SkillLibrarySelection[], () => void>();

export function assertPreparedSkillLibrarySelection(
  selections?: readonly SkillLibrarySelection[],
): void {
  if (selections) {
    preparedSelections.get(selections)?.();
  }
}

function bindPreparedSelection(prepared: {
  value: SkillLibrarySelection[];
  assertCurrent: () => void;
}) {
  const pins = captureSkillLibrarySelection(prepared.value);
  preparedSelections.set(prepared.value, () => {
    prepared.assertCurrent();
    if (!isDeepStrictEqual(pins, prepared.value)) {
      throw new SkillLibraryError("CONFLICT", "Prepared skill selection changed. Retry.");
    }
  });
  return prepared.value;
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
  const librarySelections = captureSkillLibrarySelection(selections);
  const libraryContext = librarySelections.length ? captureOpenClawStateWorkerContext() : undefined;
  return {
    librarySelections,
    libraryContext,
    assertCurrent: () => {
      assertCallerCurrent?.();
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
  return await readSkillLibraryManifestTree(directory, metadata.files_json, selection.revision);
}

export async function seedSkillLibrarySelection(
  authority: SkillLibraryAuthority,
  options: OpenClawStateDatabaseOptions = {},
): Promise<SkillLibrarySelection[]> {
  if (!authority.profileId) {
    return [];
  }
  const prepared = await captureSkillLibraryAccess(authority, options).read("seed", undefined);
  return bindPreparedSelection(prepared);
}

export type PreparedSkillLibrarySession = SkillLibraryReadQueries["session"]["output"] & {
  assertCurrent: () => void;
};

export async function prepareSkillLibrarySession(
  authority: SkillLibraryAuthority,
  options: OpenClawStateDatabaseOptions = {},
): Promise<PreparedSkillLibrarySession> {
  const prepared = await captureSkillLibraryAccess(authority, options).read("session", undefined);
  return {
    selections: bindPreparedSelection({
      value: prepared.value.selections,
      assertCurrent: prepared.assertCurrent,
    }),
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
  const prepared = await captureSkillLibraryAccess(authority, options).read("change", {
    current: captureSkillLibrarySelection(current),
    params: { ...params },
  });
  return bindPreparedSelection(prepared);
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
  const entries = readSkillLibraryStore(
    (db) =>
      materializeSkillLibrarySelection(
        selections,
        selectSkillLibraryRevisionMetadataBatch(db, selections),
        options.env,
      ),
    options,
  );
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
  const selections = captureSkillLibrarySelection(inputSelections);
  const context = captureOpenClawStateReadWorkerContext(capturedOptions);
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
  const revisions = await readSkillLibrarySelectionDescriptions(selections, capturedOptions);
  assertCurrent();
  const result =
    revisions &&
    (await runSkillLibraryFilesystemTask({
      kind: "selection",
      selections,
      revisions,
      stateDir: resolveStateDir(capturedOptions.env),
    }));
  assertCurrent();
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
