import { Value } from "typebox/value";
import * as Checks from "./compiled/protocol.generated/session-result-validators.js";
import { createProtocolValidator } from "./protocol-validator.js";
import { NativeSubagentsSnapshotSchema } from "./schema/native-subagents.js";
import {
  SessionsGoalMutationResultSchema,
  type SessionsGoalMutationResult,
} from "./schema/sessions-goal.js";
import { SessionsResolveResultSchema } from "./schema/sessions-resolve.js";

export const validateNativeSubagentsSnapshot = createProtocolValidator(
  NativeSubagentsSnapshotSchema,
  Checks.isNativeSubagentsSnapshot,
);
/**
 * A goal-mutation receipt embeds the whole goal, so this validator must track the
 * goal schema exactly: an optional field the generated fast check does not know
 * would make every receipt carrying it look corrupt. It therefore reads the schema
 * directly instead of the generated predicate (the shared generated module on this
 * base is stale for unrelated schemas, so regenerating it is not a local change).
 */
export const validateSessionsGoalMutationResult = createProtocolValidator(
  SessionsGoalMutationResultSchema,
  (data): data is SessionsGoalMutationResult => Value.Check(SessionsGoalMutationResultSchema, data),
);
export const validateSessionsResolveResult = createProtocolValidator(
  SessionsResolveResultSchema,
  Checks.isSessionsResolveResult,
);
