import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type SkillLibraryErrorCode =
  | "IDENTITY_REQUIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "NAME_CONFLICT"
  | "INVALID_BUNDLE"
  | "POLICY_BLOCKED"
  | "AUTHORITY_EXPIRED"
  | "LIMIT";

export const SkillLibraryError = resolveGlobalSingleton(
  Symbol.for("openclaw.skillLibraryError"),
  () =>
    class extends Error {
      constructor(
        readonly code: SkillLibraryErrorCode,
        message: string,
        readonly currentRevision?: string,
        options?: ErrorOptions,
      ) {
        super(message, options);
        this.name = "SkillLibraryError";
      }
    },
);
export type SkillLibraryError = InstanceType<typeof SkillLibraryError>;
