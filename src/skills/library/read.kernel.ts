import type {
  SkillLibrarySelection,
  SkillsLibraryActivateParams,
} from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { SKILL_LIBRARY_MAX_SELECTIONS } from "../../../packages/gateway-protocol/src/skill-library-limits.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { getAdmittedSqliteSchemaFacts } from "../../infra/sqlite-schema-facts.js";
import { runSqliteDeferredTransactionSync } from "../../infra/sqlite-transaction.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { SkillLibraryError } from "../skill-library-error.js";
import type {
  SkillLibraryReadInput,
  SkillLibraryReadOutput,
  SkillLibrarySelectionRead,
} from "./read.contract.js";
import {
  hydrateSkillLibraryWorkerAuthority,
  listSkillLibraryInDatabase,
  projectSkillLibraryPresentation,
  readSkillLibraryMetadataInDatabase,
  resolveSkillLibraryPresentationInDatabase,
} from "./service.kernel.js";
import {
  selectSkillLibraryEntries,
  resolveSkillLibraryActor,
  resolveSkillLibraryActorFromProfile,
  requireSkillLibraryEntry,
  requireSkillLibraryProfile,
  requireSkillLibraryUpload,
  selectSkillLibraryRevisionMetadata,
  type SkillLibraryAuthority,
} from "./store.js";

function seed(
  db: EngineConnection,
  authority: SkillLibraryAuthority,
  preparedActor?: ReturnType<typeof resolveSkillLibraryActor>,
): SkillLibrarySelectionRead {
  if (!authority.profileId || !tableExists(db, "skill_library_entries")) {
    return { selections: [], revisions: [] };
  }
  const actor = preparedActor ?? resolveSkillLibraryActor(db, authority);
  const { profileId } = actor;
  const entries = selectSkillLibraryEntries(db, authority, { enabledOnly: true }, actor)
    .filter(
      (entry) =>
        entry.ownerProfileId === profileId || entry.ownerProfileId === null || entry.shared,
    )
    .toSorted(
      (a, b) =>
        Number(b.ownerProfileId === profileId) - Number(a.ownerProfileId === profileId) ||
        (a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0),
    )
    .slice(0, SKILL_LIBRARY_MAX_SELECTIONS);
  return {
    selections: entries.map(({ skillId, revision, name, ownerProfileId }) => ({
      skillId,
      revision,
      name,
      ownerProfileId,
    })),
    revisions: entries.map(({ description, slug }) => ({ description, slug })),
  };
}

function change(
  db: EngineConnection,
  authority: SkillLibraryAuthority,
  current: readonly SkillLibrarySelection[],
  params: SkillsLibraryActivateParams,
) {
  const actor = resolveSkillLibraryActor(db, authority);
  const next = new Map(current.map((item) => [item.skillId, item]));
  const revisions = new Map<string, { description: string; slug: string }>();
  const ids = params.skillId ? [params.skillId] : current.map((item) => item.skillId);
  for (const skillId of ids) {
    const entry = requireSkillLibraryEntry(db, skillId, authority, false, actor);
    if (entry.removed) {
      throw new SkillLibraryError(
        "NOT_FOUND",
        "Removed skill cannot be selected. Existing pinned selections remain available.",
      );
    }
    const revision = params.revision ?? entry.revision;
    const metadata = selectSkillLibraryRevisionMetadata(db, skillId, revision);
    if (!metadata) {
      throw new SkillLibraryError("NOT_FOUND", "Skill revision not found.");
    }
    revisions.set(skillId, { description: metadata.description, slug: entry.slug });
    next.set(skillId, {
      skillId,
      revision,
      name: entry.name,
      ownerProfileId: entry.ownerProfileId,
    });
  }
  if (next.size > SKILL_LIBRARY_MAX_SELECTIONS) {
    throw new SkillLibraryError("LIMIT", "A session can select at most 64 library skills.");
  }
  const selections = [...next.values()].toSorted((a, b) =>
    a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0,
  );
  return { selections, revisions: selections.map(({ skillId }) => revisions.get(skillId)) };
}

export const skillLibraryReadOperations = {
  "skillLibrary.read": (
    input: SkillLibraryReadInput,
    db: EngineConnection,
  ): SkillLibraryReadOutput => {
    if (
      input.kind === "seed" &&
      (!input.authority.profileId ||
        getAdmittedSqliteSchemaFacts(db)?.tables.has("skill_library_entries") === false)
    ) {
      return {
        type: "skillLibrary.read",
        kind: "seed",
        value: { selections: [], revisions: [] },
        profileIds: [],
      };
    }
    const profileIds = new Set<string>();
    const authority = hydrateSkillLibraryWorkerAuthority(input.authority, profileIds);
    if (input.kind === "session") {
      const actor = resolveSkillLibraryActorFromProfile(
        authority,
        input.authority.config,
        input.sessionFacts.profile,
      );
      if (authority.profileId) {
        profileIds.add(authority.profileId);
      }
      if (actor.profileId) {
        profileIds.add(actor.profileId);
      }
      return {
        type: "skillLibrary.read",
        kind: "session",
        value: {
          ...(!authority.profileId ||
          getAdmittedSqliteSchemaFacts(db)?.tables.has("skill_library_entries") === false
            ? { selections: [], revisions: [] }
            : runSqliteDeferredTransactionSync(db, () => seed(db, authority, actor))),
          presentation: projectSkillLibraryPresentation(actor, input.sessionFacts.multipleProfiles),
        },
        profileIds: [...profileIds],
      };
    }
    const value = runSqliteDeferredTransactionSync(db, () => {
      if (
        !["profile", "presentation", "list", "seed"].includes(input.kind) &&
        !tableExists(db, "skill_library_entries")
      ) {
        if (input.kind === "pins" && !input.params.length) {
          return [];
        }
        throw new SkillLibraryError("NOT_FOUND", "Skill not found in your accessible library.");
      }
      switch (input.kind) {
        case "presentation":
          return resolveSkillLibraryPresentationInDatabase(db, authority);
        case "list":
          return listSkillLibraryInDatabase(db, authority, input.params);
        case "profile":
          return requireSkillLibraryProfile(db, authority);
        case "entry":
          return requireSkillLibraryEntry(db, input.params.skillId, authority, input.params.write);
        case "read":
          return readSkillLibraryMetadataInDatabase(
            db,
            authority,
            input.params.skillId,
            input.params.revision,
            input.params.selectedRevision,
          );
        case "upload":
          return requireSkillLibraryUpload(db, input.params.uploadId, authority);
        case "seed":
          return seed(db, authority);
        case "change":
          return change(db, authority, input.params.current, input.params.params);
        case "pins":
          break;
      }
      const actor = input.params.length ? resolveSkillLibraryActor(db, authority) : undefined;
      return input.params.map((pin) => {
        const [entry] = selectSkillLibraryEntries(
          db,
          authority,
          { skillId: pin.skillId, revision: pin.revision, selectedBySession: true },
          actor,
        );
        if (!entry) {
          throw new SkillLibraryError(
            "NOT_FOUND",
            "A pinned skill revision is unavailable. Restore the library or detach it explicitly.",
          );
        }
        return {
          ...pin,
          slug: entry.slug,
          description: entry.description,
          ownerLabel: entry.ownerLabel,
        };
      });
    });
    return {
      type: "skillLibrary.read",
      kind: input.kind,
      value,
      profileIds: [...profileIds],
    } as SkillLibraryReadOutput; // SAFETY: Each input.kind selects its matching result above.
  },
};
