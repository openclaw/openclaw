import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** A retained session actor can no longer authorize work after its storage admission ends. */
export const SessionActorStorageAdmissionEndedError = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionActorStorageAdmissionEndedError"),
  () =>
    class StorageAdmissionEndedError extends Error {
      constructor() {
        super("Chat session storage admission ended");
        this.name = "SessionActorStorageAdmissionEndedError";
      }
    },
);

/** Accept the pre-typed error emitted by older retained session actor admissions. */
export function isSessionActorStorageAdmissionEndedError(error: unknown): boolean {
  return (
    error instanceof SessionActorStorageAdmissionEndedError ||
    (error instanceof Error && error.message === "Chat session storage admission ended")
  );
}
