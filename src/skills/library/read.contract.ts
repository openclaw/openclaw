import type {
  SkillLibraryEntry,
  SkillLibrarySelection,
  SkillsLibraryActivateParams,
  SkillsLibraryListParams,
  SkillsLibraryListResult,
  SkillsLibraryReadResult,
} from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { DB as StateDatabase } from "../../state/openclaw-state-db.generated.js";

export type SkillLibraryWorkerAuthority = {
  roleSubject?: import("../../gateway/operator-role-enforcement.js").OperatorRoleSubject;
  profileId?: string;
  namespace?: "personal";
  scopes: readonly string[];
  ownerDevice?: boolean;
  config: OpenClawConfig;
};
export type SkillLibrarySelectionRead = {
  selections: SkillLibrarySelection[];
  revisions: Array<{ description: string; slug?: string } | undefined>;
};

export type SkillLibraryReadQueries = {
  profile: { input: undefined; output: string };
  entry: { input: { skillId: string; write?: boolean }; output: SkillLibraryEntry };
  upload: { input: { uploadId: string }; output: StateDatabase["skill_library_uploads"] };
  presentation: {
    input: undefined;
    output: Pick<
      SkillsLibraryListResult,
      "profileId" | "multipleProfiles" | "defaultTarget" | "canManageWorkspace"
    >;
  };
  list: { input: SkillsLibraryListParams; output: SkillsLibraryListResult };
  read: {
    input: { skillId: string; revision?: string; selectedRevision?: string };
    output: Pick<SkillsLibraryReadResult, "entry" | "revisions"> & { manifestJson: string };
  };
  seed: { input: undefined; output: SkillLibrarySelectionRead };
  session: {
    input: undefined;
    output: SkillLibrarySelectionRead & {
      presentation: SkillLibraryReadQueries["presentation"]["output"];
    };
  };
  change: {
    input: { current: readonly SkillLibrarySelection[]; params: SkillsLibraryActivateParams };
    output: SkillLibrarySelectionRead;
  };
  pins: {
    input: readonly SkillLibrarySelection[];
    output: NonNullable<SkillsLibraryListResult["session"]>["selections"];
  };
};
export type SkillLibraryReadInput = {
  [K in keyof SkillLibraryReadQueries]: {
    kind: K;
    params: SkillLibraryReadQueries[K]["input"];
    authority: SkillLibraryWorkerAuthority;
  } & (K extends "session"
    ? {
        sessionFacts: {
          profile?: { id: string; role: string | null; githubLogin: string | null };
          multipleProfiles: boolean;
        };
      }
    : unknown);
}[keyof SkillLibraryReadQueries];
export type SkillLibraryReadOutput = {
  [K in keyof SkillLibraryReadQueries]: {
    type: "skillLibrary.read";
    kind: K;
    value: SkillLibraryReadQueries[K]["output"];
    profileIds: string[];
  };
}[keyof SkillLibraryReadQueries];
