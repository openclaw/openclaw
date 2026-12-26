import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { Errors } from "typebox/schema";
import { SessionGitHubActionParamsSchema } from "./schema/session-github-publication.js";
import type { ValidationError } from "./validation-errors.js";

type GitHubActionBranch = TSchema & {
  properties?: { action?: { const?: unknown } };
};

const actionBranches = new Map<string, TSchema>();
for (const branch of SessionGitHubActionParamsSchema.anyOf as GitHubActionBranch[]) {
  const action = branch.properties?.action?.const;
  if (typeof action === "string" && !actionBranches.has(action)) {
    actionBranches.set(action, branch);
  }
}

// The action union reports every member's complaints at once, so an oversized
// create_issue body is answered with prepare_pr/inspect_pr constraints. When
// the payload names a known action, validate against that member alone so the
// diagnostic names the field and limit that actually rejected it.
export function githubActionDiagnostics(data: unknown): ValidationError[] | undefined {
  const action = asNullableRecord(data)?.action;
  const branch = typeof action === "string" ? actionBranches.get(action) : undefined;
  return branch ? (Errors(branch, data)[1] as ValidationError[]) : undefined;
}
