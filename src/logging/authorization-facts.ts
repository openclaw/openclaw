import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createSubsystemLogger } from "./subsystem.js";

export type AuthorizationFactDiagnosis = {
  publicationState: "pending" | "committed";
  before: Record<string, unknown>;
  after: Record<string, unknown>;
};

/** Hash only supplied authorization facts, never config, messages, or exception text. */
export function createAuthorizationFactReporter() {
  let reported = false;
  return (boundary: string, diagnosis: AuthorizationFactDiagnosis) => {
    if (reported) {
      return;
    }
    reported = true;
    const { before, after, publicationState } = diagnosis;
    const hash = (value: unknown) =>
      createHash("sha256")
        .update(JSON.stringify(value) ?? "undefined")
        .digest("hex");
    const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((field) => !isDeepStrictEqual(before[field], after[field]))
      .map((field) => ({ field, before: hash(before[field]), after: hash(after[field]) }));
    createSubsystemLogger("gateway/session-authorization").warn(
      "Session authorization facts changed",
      {
        boundary,
        publicationState,
        changes: JSON.stringify(changes),
      },
    );
  };
}
